import type { Filesystem, Host } from "./api";
import { clockOffsetMs } from "./clock";
import { ABSENT } from "./format";

/**
 * The one definition of whether a host is reporting.
 *
 * It had grown three times over: the fleet column used 3x the scrape
 * interval, the fleet page's "N reporting" tile reimplemented the same rule
 * privately, and the host detail header used FIVE intervals with its own
 * vocabulary. Two of those can disagree on screen at the same moment -- a
 * tile saying 19 of 19 above a row marked offline, or a fleet list calling a
 * host down while its own detail page calls it reporting -- with nothing to
 * tell a user which is right.
 *
 * The threshold mirrors the product's own definition rather than inventing a
 * second one: the design spec's alerting rule is host-down = no POST within
 * 3x the scrape interval, and internal/agent/config/config.go fixes that
 * interval at 60s. When the alerting engine lands, the fleet list and the
 * engine must not disagree about which hosts are down.
 */
const SCRAPE_INTERVAL_S = 60;
// Exported because the host page's header judges the same fact and used to
// carry its own five-minute constant. A host last seen four minutes ago then
// had its header say "offline", its traffic gauges blanked, its fleet row
// marked critical -- and the "Needs attention" panel directly below all of
// that say nothing needed attention. One definition of down, in the one place
// that states why it is three scrapes.
//
// There is a SECOND copy, in Go: conditions.StaleAfter, which is what the hub
// judges a `silent` condition by. It cannot import this one and no compiler in
// this repo can see across that boundary -- so a change here is only half a
// change. The comment on the other side says the same.
//
// It stays here rather than arriving from the hub because it is not a
// condition: this is the online/offline chip and, as MOUNT_STALE_MS below, the
// rule that retires a mount from the Disk cell. Both have to answer for hosts
// and mounts no condition covers, and both have to answer before any fetch has
// landed.
export const STALE_THRESHOLD_MS = 3 * SCRAPE_INTERVAL_S * 1000;

/**
 * How far a mount's last reading may trail its host's own last_seen before
 * netra stops calling it one of the host's filesystems.
 *
 * The same three scrapes the host-down rule takes, and deliberately tight
 * rather than generous, because the filesystem collector runs on EVERY scrape
 * tick rather than on an interval of its own (cmd/netra-agent/main.go) -- so
 * a mount's ts and its host's last_seen come out of the same batch. That is
 * the difference from DriveStaleAfter in internal/hub/conditions, which is a
 * week wide because AGENT_SMART_INTERVAL is the operator's to set.
 */
export const MOUNT_STALE_MS = STALE_THRESHOLD_MS;

/**
 * The mounts a host still has, from the gauge the hub stores per filesystem.
 *
 * The rule is one comparison, and it is against the HOST'S OWN last_seen
 * rather than the wall clock -- the discipline the hub's DriveIsCurrent follows,
 * and the reason is the same: an agent with a skewed clock would otherwise
 * lose its whole inventory to a fact about its NTP config. So:
 *
 *   host silent    -> every mount's ts sits at last_seen -> all kept, and
 *                     their readings are the last anybody measured, which for
 *                     a disk is still true. This is the case the gauge exists
 *                     for: a NAS switched off overnight keeps its Disk cell.
 *   host reporting,
 *   one mount old  -> that mount is RETIRED. Dropped.
 *
 * The second half is not hypothetical. `filesystems` is never pruned, so a
 * mount keeps its row forever after the agent stops naming it -- and the
 * fleet's Disk cell picks the fullest mount on the host, so a retired one
 * frozen at 94 % does not merely linger, it WINS, and the row then names a
 * disk nobody is measuring. That is what latestValue in lib/metrics.ts was
 * defending against by reading the window's last slot; this replaces that
 * defence rather than removing it, because the window's last slot is also
 * what went blank when the host went away.
 *
 * A mount with no ts is kept, on DriveIsCurrent's reasoning: with no
 * reference point the honest answer is the reading netra holds.
 *
 * null when the host carries no `filesystems` at all -- an older hub, or one
 * of the hand-built literals in the tests. Callers fall back to their
 * window-derived reading on null, and treat [] as "asked, and there are none".
 */
export function currentFilesystems(
  host: Pick<Host, "last_seen" | "filesystems">,
): Filesystem[] | null {
  const rows = host.filesystems;
  if (rows === undefined) return null;
  const seen =
    host.last_seen === null ? NaN : new Date(host.last_seen).getTime();
  if (Number.isNaN(seen)) return rows.slice();
  return rows.filter((fs) => {
    if (fs.ts === null || fs.ts === undefined) return true;
    const at = new Date(fs.ts).getTime();
    if (Number.isNaN(at)) return true;
    return seen - at <= MOUNT_STALE_MS;
  });
}

/**
 * How many recorded state changes in the last hour make a systemd unit
 * "restarting repeatedly".
 *
 * One definition for the whole UI: the host page's warning band decides
 * whether to warn about a unit, and the Units table decides whether to badge
 * its restart count, and a table that badges a unit the band calls fine is
 * worse than either answer on its own.
 *
 * Mirrors systemdstate.FlapThreshold in the hub, which is the copy that
 * decides whether the unit is returned by /units at all. No compiler can see
 * across that boundary -- change both.
 */
export const FLAP_THRESHOLD = 4;

export type HostStatus = {
  /** "off" is neither healthy nor a fault: a host flagged `intermittent` that
   * is not reporting, which is expected of it. */
  severity: "ok" | "warning" | "critical" | "off";
  /** The WORD inside the chip. Severity never rides on colour alone. */
  label: string;
};

// reportsSporadically and SPORADIC_MISS_RATIO used to live here: a count of
// missing buckets over whatever range the reader had picked.
//
// The hub decides it now (conditions.SporadicSeverity), over a FIXED window,
// and that is the point rather than a relocation. A judgement made over the
// range picker's window is a fact about the reader as much as about the host:
// change the range and the badge appeared or disappeared. It is the same shape
// error that took `oom` and `dropped` out of conditions entirely.
//
// The chip reads the host's `sporadic` condition instead -- see hostPill in
// features/fleet/hostColumns.tsx.

// `now` is browser time, `seen` the hub's: without the offset a browser clock
// a few minutes off flips every host. NaN for an unreadable timestamp.
function hubAgeMs(seen: string, now: Date): number {
  return now.getTime() + clockOffsetMs() - new Date(seen).getTime();
}

export function hostStatus(
  host: Pick<Host, "last_seen" | "received_at" | "intermittent">,
  now: Date = new Date(),
): HostStatus {
  // received_at is the hub's clock; last_seen is the agent's, and a slow
  // agent clock would otherwise read as offline while it is still talking.
  const seen = host.received_at ?? host.last_seen;
  if (seen === null) {
    // Never seen is not the same fact as gone quiet, and the host admin page
    // shows it as the expected state right after creation -- but for
    // anything watching the fleet, a host that has never reported is exactly
    // as absent as one that stopped. Flagged intermittent or not: it is not
    // set up yet, rather than switched off.
    return { severity: "critical", label: "never seen" };
  }
  const ageMs = hubAgeMs(seen, now);
  if (!Number.isFinite(ageMs) || ageMs > STALE_THRESHOLD_MS) {
    return host.intermittent
      ? { severity: "off", label: "off" }
      : { severity: "critical", label: "offline" };
  }
  return { severity: "ok", label: "online" };
}

/** True when the host is currently reporting — the tile's question.
 *
 * A sporadic host counts as reporting: it IS answering, just badly, and the
 * tile counts hosts the hub is hearing from. Its trouble is said in its own
 * row rather than by subtracting it from a headline count. A host that is
 * "off" does not: nothing is wrong with it, but it sends nothing either. */
export function isReporting(
  host: Pick<Host, "last_seen" | "received_at" | "intermittent">,
  now: Date = new Date(),
): boolean {
  const { severity } = hostStatus(host, now);
  return severity !== "critical" && severity !== "off";
}

/**
 * How long ago the hub last heard from a host, in ms, on the clock
 * hostStatus judges by. Null for a host never seen.
 */
export function heardAgoMs(
  host: Pick<Host, "last_seen" | "received_at">,
  now: Date = new Date(),
): number | null {
  const seen = host.received_at ?? host.last_seen;
  if (seen === null) return null;
  const ageMs = hubAgeMs(seen, now);
  return Number.isFinite(ageMs) ? Math.max(0, ageMs) : null;
}

/**
 * Whether a host has missed a scrape: its age is then worth saying on its
 * own row. Two intervals, not one: the page polls once a minute too, so a
 * healthy host is routinely up to a minute old plus the poll's own age.
 */
export function isLagging(
  host: Pick<Host, "last_seen" | "received_at">,
  now: Date = new Date(),
): boolean {
  const age = heardAgoMs(host, now);
  return age === null || age > 2 * SCRAPE_INTERVAL_S * 1000;
}

/**
 * The size to STATE for a host's memory: what is installed, which is what the
 * machine was sold with, rather than the usable total the kernel reports. A
 * 32 GB machine is not a 31 GB one.
 *
 * For printing only. A percentage divides by the usable total: the reserved
 * part can never be used, so against the installed size a full host would
 * stop short of 100%.
 *
 * The usable total when the installed size is unknown, or below it and so
 * plainly wrong.
 */
export function statedMemory(
  installed: number | null | undefined,
  usable: number | null,
): number | null {
  if (installed == null) return usable;
  return usable !== null && installed < usable ? usable : installed;
}

/**
 * The operating system, as a name rather than as an identifier.
 *
 * os_name is meant to carry the distribution -- every fixture in the repo
 * seeds it that way ("Ubuntu 24.04.1 LTS", "Debian GNU/Linux 12 (bookworm)")
 * -- but an agent that cannot read /etc/os-release falls back to Go's GOOS,
 * which is a build constant and always lowercase. Printing that raw put
 * "linux" on the page: true, but written as a compiler token rather than as
 * the name of an operating system.
 *
 * An explicit table, not capitalize(): capitalising GOOS gives "Darwin" for a
 * Mac and "Freebsd" for a BSD, and those are both wrong in a way that reads
 * as carelessness. A platform not in the table passes through untouched,
 * which is right for a distro string and harmless for anything else.
 *
 * Lives here rather than privately in the Overview tab that first needed it:
 * the host page's own header prints the same field two inches above the
 * System card, so a private copy in one of them is exactly how the header
 * came to read "linux" under a card reading "Linux".
 */
const OS_LABELS: Record<string, string> = {
  linux: "Linux",
  darwin: "macOS",
  windows: "Windows",
  freebsd: "FreeBSD",
  openbsd: "OpenBSD",
  netbsd: "NetBSD",
};

export function osLabel(name: string | null): string {
  if (name === null || name === "") return ABSENT;
  return OS_LABELS[name] ?? name;
}
