// md arrays: the words and figures the Storage tab, the Overview and the drive
// rows say about them. Read from the agent's snapshot, said in plain words:
// mdstat's [UU_] and sysfs's "recover" mean nothing to someone asking whether
// the array is fine.

import type { MdArray, MdMember, MdSync } from "../../lib/api";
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
// Lowercase, like every other status badge in the app.
const SYNC_STATUS: Record<string, ArrayStatus> = {
  check: { label: "checking", severity: "neutral" },
  repair: { label: "repairing", severity: "neutral" },
  resync: { label: "resyncing", severity: "warning" },
  recover: { label: "rebuilding", severity: "warning" },
  reshape: { label: "reshaping", severity: "warning" },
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
      ? { label: "rebuilding", severity: "warning" }
      : { label: "degraded", severity: "critical" };
  // A host gone quiet says nothing about a healthy array now.
  if (a.stale) return { label: "no report", severity: "neutral" };
  if (syncing(a))
    return (
      SYNC_STATUS[a.sync_action] ?? {
        label: a.sync_action,
        severity: "neutral",
      }
    );
  if (a.sync_action === "frozen")
    return { label: "sync paused", severity: "neutral" };
  return { label: "healthy", severity: "ok" };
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

/** True when mismatch_cnt says something about the array as it is: a check
 * or repair counting now, or the last one's result on an idle array. A
 * rebuild leaves the old count standing, and a quiet host's is old news. */
export function mismatchesCurrent(a: MdArray): boolean {
  if (a.stale) return false;
  return a.sync_action === "check" || a.sync_action === "repair" || !syncing(a);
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

/** The md syncs over a window, and the window: the mismatch chart's input. */
export interface ArraySyncs {
  syncs: MdSync[];
  window: { from: string; to: string };
}

/** md's own word for a sync as the table says it: "recover" is a rebuild. */
export const SYNC_WORD: Record<string, string> = {
  check: "check",
  repair: "repair",
  resync: "resync",
  recover: "rebuild",
  reshape: "reshape",
};

/** The finished checks and repairs of one array that counted mismatches,
 * oldest first: the steps of its mismatch chart. */
export function mismatchChecks(
  syncs: readonly MdSync[],
  name: string,
): { at: number; count: number }[] {
  return syncs
    .filter(
      (s) =>
        s.name === name &&
        (s.action === "check" || s.action === "repair") &&
        s.completed === true &&
        s.ended_at !== null &&
        s.mismatch_cnt !== null,
    )
    .map((s) => ({ at: Date.parse(s.ended_at!), count: s.mismatch_cnt! }))
    .sort((a, b) => a.at - b.at);
}

/**
 * The mismatch count as a step across the window, in `points` even steps:
 * each check sets the value until the next. null before the first check the
 * hub knows of, so a chart does not draw a count nobody measured.
 */
export function mismatchSteps(
  checks: readonly { at: number; count: number }[],
  window: { from: string; to: string },
  points: number,
): (number | null)[] {
  const from = Date.parse(window.from);
  const to = Date.parse(window.to);
  const out: (number | null)[] = [];
  for (let i = 0; i < points; i++) {
    const t = from + ((to - from) * i) / Math.max(points - 1, 1);
    let v: number | null = null;
    for (const c of checks) if (c.at <= t) v = c.count;
    out.push(v);
  }
  return out;
}

/** The change over the steps: the last value less the first one drawn.
 * null with fewer than one value. */
export function mismatchChange(
  steps: readonly (number | null)[],
): number | null {
  const drawn = steps.filter((v): v is number => v !== null);
  if (drawn.length === 0) return null;
  return drawn[drawn.length - 1]! - drawn[0]!;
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
