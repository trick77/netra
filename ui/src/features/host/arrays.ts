// md arrays: the words and figures the Storage tab, the Overview and the drive
// rows say about them. Read from the agent's snapshot, said in plain words:
// mdstat's [UU_] and sysfs's "recover" mean nothing to someone asking whether
// the array is fine.

import type { MdArray, MdMember } from "../../lib/api";
import { relative } from "../../lib/format";
import type { Severity } from "../../ui/Badge";

/** True while md is working on the array: a check, a repair, a rebuild.
 * "frozen" is a sync held, not running, and "" a level without one (raid0).
 * The same words store/deviationscan.go leaves out of md_sync. */
export function syncing(a: Pick<MdArray, "sync_action">): boolean {
  return (
    a.sync_action !== "" &&
    a.sync_action !== "idle" &&
    a.sync_action !== "frozen"
  );
}

/** The drive a member sits on: sdd1 → sdd, nvme0n1p2 → nvme0n1, sdf → sdf. */
export function memberDrive(device: string): string {
  const p = /^(nvme\d+n\d+|mmcblk\d+|nbd\d+)p\d+$/.exec(device);
  if (p) return p[1]!;
  const d = /^((?:sd|vd|xvd|hd)[a-z]+)\d+$/.exec(device);
  if (d) return d[1]!;
  return device;
}

/** The arrays each drive belongs to, by drive name, in array order. */
export function arraysByDrive(
  arrays: readonly MdArray[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const a of arrays) {
    for (const m of a.members) {
      const drive = memberDrive(m.device);
      const names = out.get(drive) ?? [];
      if (!names.includes(a.name)) names.push(a.name);
      out.set(drive, names);
    }
  }
  return out;
}

export interface ArrayStatus {
  label: string;
  severity: Severity;
}

// Rebuilding is a warning, not critical: md is already fixing it and nobody
// has to act. Critical is kept for a degraded array md is NOT fixing.
const SYNC_STATUS: Record<string, ArrayStatus> = {
  check: { label: "Checking", severity: "neutral" },
  repair: { label: "Repairing", severity: "neutral" },
  resync: { label: "Resyncing", severity: "warning" },
  recover: { label: "Rebuilding", severity: "warning" },
  reshape: { label: "Reshaping", severity: "warning" },
};

/** True while md puts a missing disk back. Only "recover" does: a check,
 * a resync or a reshape on a degraded array leaves it as degraded as before. */
export function rebuilding(a: Pick<MdArray, "sync_action">): boolean {
  return a.sync_action === "recover";
}

/** The one word an array's row leads with. */
export function arrayStatus(a: MdArray): ArrayStatus {
  // Degraded outranks a quiet host: the last word heard is one disk from
  // data loss, and the host may have gone quiet for the same reason.
  if (a.degraded > 0)
    return rebuilding(a) && !a.stale
      ? { label: "Rebuilding", severity: "warning" }
      : { label: "Degraded", severity: "critical" };
  // A host gone quiet says nothing about a healthy array now.
  if (a.stale) return { label: "No report", severity: "neutral" };
  const work = syncing(a);
  if (work)
    return (
      SYNC_STATUS[a.sync_action] ?? {
        label: capitalise(a.sync_action),
        severity: "neutral",
      }
    );
  if (a.sync_action === "frozen")
    return { label: "Sync paused", severity: "neutral" };
  return { label: "Healthy", severity: "ok" };
}

const SYNC_NAME: Record<string, string> = {
  check: "Consistency check",
  repair: "Repair",
  resync: "Resync",
  recover: "Rebuild",
  reshape: "Reshape",
};

/** "Consistency check", "Rebuild onto sde1": what md is doing, in words. */
export function syncName(a: MdArray): string {
  const name = SYNC_NAME[a.sync_action] ?? capitalise(a.sync_action);
  const targets = a.members
    .filter((m) => memberKind(m, a) === "rebuilding")
    .map((m) => m.device);
  return targets.length > 0 ? `${name} onto ${targets.join(", ")}` : name;
}

/** "RAID 1", "linear". */
export function levelName(level: string): string {
  const m = /^raid(\d+)$/.exec(level);
  return m ? `RAID ${m[1]}` : level;
}

export type MemberKind = "ok" | "faulty" | "rebuilding" | "spare" | "other";

/**
 * A member as one word. A spare holding a slot while md recovers is the one
 * it is writing onto: sysfs calls it a spare until the rebuild ends. Any
 * other state (blocked, write_error) is shown as sysfs spells it.
 */
export function memberKind(m: MdMember, a: MdArray): MemberKind {
  // write_mostly rides along with in_sync and is no trouble.
  const states = m.state.split(",").filter((s) => s !== "write_mostly");
  if (states.includes("faulty")) return "faulty";
  if (states.length !== 1) return "other";
  if (states[0] === "in_sync") return "ok";
  if (states[0] === "spare")
    return m.slot !== undefined && rebuilding(a) ? "rebuilding" : "spare";
  return "other";
}

/** True when a spare sits ready but md is not recovering onto it. */
export function spareWaiting(a: MdArray): boolean {
  return !rebuilding(a) && a.members.some((m) => memberKind(m, a) === "spare");
}

/** The slots no member holds: a disk that left and nothing took its place. */
export function emptySlots(a: MdArray): number[] {
  const held = new Set(
    a.members.map((m) => m.slot).filter((s) => s !== undefined),
  );
  const out: number[] = [];
  for (let i = 0; i < a.raid_disks; i++) if (!held.has(i)) out.push(i);
  return out;
}

/** How many disks a level can lose; null where that is not one number. */
function tolerance(a: MdArray): number | null {
  switch (a.level) {
    case "raid1":
      return Math.max(a.raid_disks - 1, 0);
    case "raid4":
    case "raid5":
      return 1;
    case "raid6":
      return 2;
    default:
      return null;
  }
}

/** True once a degraded array cannot lose another disk. raid10's answer
 * depends on WHICH disk went, so it counts as none left: the safe reading. */
export function noRedundancy(a: MdArray): boolean {
  const t = tolerance(a);
  return a.degraded > 0 && (t === null || a.degraded >= t);
}

/** "1 h 45 min", "12 min", "< 1 min". */
export function etaText(seconds: number): string {
  if (seconds < 60) return "< 1 min";
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest === 0 ? `${h} h` : `${h} h ${rest} min`;
}

/**
 * When the sync ends, on the reader's clock: "21:48" today, "Sun 03:12"
 * later. From the reading's own time, not now: eta_s was true at ts.
 */
export function etaClock(
  a: Pick<MdArray, "ts" | "eta_s">,
  now: Date = new Date(),
  tz?: string,
): string | null {
  if (a.eta_s === null) return null;
  const start = Date.parse(a.ts);
  if (Number.isNaN(start)) return null;
  const end = new Date(start + a.eta_s * 1000);
  const day = (d: Date) =>
    d.toLocaleDateString("en-GB", { timeZone: tz, dateStyle: "short" });
  const time = end.toLocaleTimeString("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  if (day(end) === day(now)) return time;
  // A weekday alone names the wrong week once the end is 6 days or more out.
  const far = end.getTime() - now.getTime() >= 6 * 86_400_000;
  const date = end.toLocaleDateString(
    "en-GB",
    far
      ? { timeZone: tz, day: "numeric", month: "short" }
      : { timeZone: tz, weekday: "short" },
  );
  return `${date} ${time}`;
}

/** True when the Overview should name the array: md is working on it, or it
 * is degraded. A quiet host's sync is not news; its degraded array is. */
export function needsMention(a: MdArray): boolean {
  return a.degraded > 0 || (!a.stale && syncing(a));
}

/** What follows the array's badge on the Overview: "89.6 %, 1 h 45 min
 * left", or "no rebuild running" for a degraded array md is not fixing. */
export function mentionDetail(a: MdArray, now?: Date): string {
  if (a.stale) return `last reported ${relative(a.ts, now)}`;
  const parts: string[] = [];
  if (a.degraded > 0 && !rebuilding(a))
    parts.push(spareWaiting(a) ? "rebuild not started" : "no rebuild running");
  if (syncing(a)) {
    const what = a.degraded > 0 && !rebuilding(a) ? `${a.sync_action} ` : "";
    if (a.progress !== null)
      parts.push(`${what}${(a.progress * 100).toFixed(1)} %`);
    if (a.eta_s !== null) parts.push(`${etaText(a.eta_s)} left`);
  }
  return parts.join(", ");
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
