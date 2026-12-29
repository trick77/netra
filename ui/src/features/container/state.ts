// The ONE container state derivation. Three surfaces render it -- the detail
// page's header badge, the fleet Containers tab and a host's own Containers
// tab -- and they render the same words for the same reason columns.tsx is
// one column set: two lists that describe the same container in different
// vocabularies is how "gone" and "silent" came to name one fact.
//
// "gone" is one of those words now rather than a pill beside them. It was a
// boolean carried alongside the state, and the two are not independent: gone
// measures container.last_seen against its HOST's last report and silent
// measures it against the clock, and since a host's last report is never in
// the future, every gone container was also silent. One row said both, and
// the fleet's silent chip counted containers whose own row called them gone.
//
// It lived in ContainerPage while only that page had a badge. The lists could
// not call it then -- the comment in columns.tsx said so -- because it needs
// sample timestamps and the fleet fan-out was believed not to have them. It
// does: containers.last_seen rides on every listing row, and both lists build
// the cpu/mem series a ContainerRow carries. Nothing about the derivation is
// page-specific, so it moved here rather than being copied.
//
// Every label names a MEASUREMENT: samples arrived, samples stopped, memory
// approached its limit, the series has a hole, Docker called the container
// unhealthy. The likely cause goes in `why`, never in the label.
//
// That last one is new, and it is the first thing here that is not derived. It
// used to say restarts reach neither the wire nor the schema, so "Series gap"
// refused to name a restart it could not measure; the agent now reads state,
// health and restart counts off the Docker socket and they arrive on the
// container row. Where Docker has SAID something, this stops inferring and
// quotes it -- but only where it can, and only while it is fresh: these
// attributes ride in on a sample, so a container that has gone silent has
// nothing current to quote and the derived branches still own it.
import type { Severity } from "../../ui/Badge";
import { clockOffsetMs } from "../../lib/clock";
import type { HostStatus } from "../../lib/host";

/** A container is silent once it has missed this many seconds of samples.
 * Three scrape intervals at the 60s default: one missed post is a hiccup,
 * three in a row is the container no longer being there. */
export const SILENT_AFTER_S = 180;

/** Memory this close to mem_limit is the warning spec 11 asks for -- the
 * OOM killer arrives before the bar reaches the end of its track. */
export const MEM_PRESSURE_PCT = 90;

/**
 * How long a container may report `health: starting` before it is stuck.
 *
 * Five minutes, which is comfortably past the longest start-period anyone
 * writes by hand and five scrape intervals at the 60s default. Under it a
 * container is doing exactly what it was told to do and saying so would put a
 * warning on every deploy; past it the healthcheck is not going to pass on its
 * own, and nothing else in netra would ever have mentioned it.
 *
 * Measured from Docker's own start time, which is why this state could not
 * exist before that was collected: `health` says a check has not passed, and
 * on its own it cannot tell two seconds from two days.
 */
export const STARTING_STUCK_S = 5 * 60;

/**
 * How young a container has to be before its uptime is worth printing.
 *
 * An hour. Uptime is not a column (see the note at the top of columns.tsx):
 * "up 41 d" is not a thing anyone scans a column for, and a column of it
 * would be blank on every host whose socket refuses inspect. It is a MARK,
 * drawn only while the answer is "this came up just now" -- which is the one
 * uptime fact worth seeing beside a container that is misbehaving.
 *
 * The accepted cost is a threshold the reader cannot see: above an hour the
 * mark's absence is indistinguishable from a container with no start time at
 * all. That is the same shape the restart mark already has -- nothing is
 * drawn rather than a dash -- and it buys a name cell that stays quiet on the
 * four hundred rows where uptime says nothing.
 *
 * The amber tier is STARTING_STUCK_S above, deliberately: the two thresholds
 * are the same clock read twice, and a second "five minutes" invented here
 * would drift the day that one moves.
 */
export const UPTIME_MARK_S = 60 * 60;

/**
 * How long this container has been up, or null when nothing here says it is.
 *
 * `now - started_at` is uptime only while the container is still REPORTING.
 * api.ts states the rule on the field itself: for a row that has gone quiet
 * the honest statement is "up for at least last_seen - started_at", because
 * nothing on the wire says it is still running. Without this guard a
 * container that came up twenty minutes ago and stopped fifteen minutes ago
 * reads `up 20 m` beside a badge saying `silent`, and the mark contradicts
 * the column next to it -- which is the bug the gone pill and the Status
 * column already had once.
 *
 * SILENT_AFTER_S is the same threshold deriveState calls it silent at, so the
 * two never disagree: the instant a row stops being Reporting, the uptime it
 * carries stops being a reading. That covers silent, gone, host-down and a
 * container Docker has exited in ONE predicate, because all four are the same
 * fact -- no sample has arrived.
 *
 * Null for an absent or unparseable start time as well, which is the null
 * `restart_count` reports and never means "just started".
 */
export function uptimeSeconds({
  startedAt,
  lastSeen,
  now,
}: {
  startedAt: string | null | undefined;
  lastSeen: string | null | undefined;
  now: Date;
}): number | null {
  if (!startedAt) return null;
  const startedMs = Date.parse(startedAt);
  if (Number.isNaN(startedMs)) return null;

  if (!lastSeen) return null;
  const lastSeenMs = Date.parse(lastSeen);
  if (Number.isNaN(lastSeenMs)) return null;
  // `now` is browser time, the sample's the hub's.
  const nowMs = now.getTime() + clockOffsetMs();
  if ((nowMs - lastSeenMs) / 1000 > SILENT_AFTER_S) return null;

  // A start time in the future is a clock skewed between the host and the
  // hub, not a container that has been up for negative time. Clamped rather
  // than printed: "up -3 m" reads as a netra bug to whoever sees it.
  return Math.max(0, Math.round((nowMs - startedMs) / 1000));
}

/**
 * What a state IS, as opposed to what it is called.
 *
 * The kind is what the counts line groups by and what `?attn=` carries, the
 * same split conditions.ts makes for hosts. Filtering on the label instead
 * would put a display string in the URL and break the filter the day the
 * wording changes -- and `host-down`'s label is not even constant, since it
 * quotes the host's own word.
 */
export type ContainerStateKind =
  | "host-down"
  | "no-samples"
  | "gone"
  | "silent"
  | "unhealthy"
  | "restarting"
  | "starting"
  | "paused"
  | "mem-pressure"
  | "series-gap"
  | "reporting";

export interface DerivedState {
  kind: ContainerStateKind;
  label: string;
  severity: Severity;
  /** The inference the label deliberately does not make. */
  why: string;
}

export interface DerivedStateInput {
  lastSampleMs: number | null;
  memUsed: number | null;
  memLimit: number | null;
  gap: boolean;
  now: Date;
  /**
   * The HOST's reporting state, from the one hostStatus() the fleet and the
   * host header already share.
   *
   * A container's samples ride in on its host's posts, so a host that went
   * quiet stops every container on it at once. Measuring silence against the
   * clock on such a host blames the container for its host's outage -- and it
   * did, calling a container silent above a button offering to purge it.
   *
   * Given the host's state, the badge names the host instead. Omitted, the
   * badge behaves as it did: callers without a host status are no worse off
   * than before.
   */
  hostState?: HostStatus;
  /**
   * containerIsGone's answer: this container stopped being reported WHILE
   * its host kept reporting.
   *
   * The input to the `gone` state, and it outranks hostState, because it is a
   * fact about the container that was established before the host went
   * anywhere -- and because the page offers a purge button on exactly this
   * condition. Without it, a container that died an hour before its host did
   * would carry a "host offline" badge saying nothing can be said about it,
   * above a button offering to delete its history.
   *
   * Measured against the host and never against the clock, so an offline host
   * marks nothing gone; see containerIsGone in columns.tsx for why that
   * direction is the safe one to fail in.
   */
  gone?: boolean;
  silentAfterS?: number;
  /**
   * When Docker says this container's current incarnation started, from
   * containers.started_at.
   *
   * The `starting` branch needs it and cannot exist without it: `health` says
   * a healthcheck has not passed yet, and NOTHING on the wire says how long
   * that has been true. A container two seconds into its start-period and one
   * wedged forever report the identical word, so without a start time the only
   * honest thing to do is say nothing -- which is what netra did.
   *
   * Null is "no agent could inspect it", and the branch then does not fire:
   * absent is not "just started".
   */
  startedAtMs?: number | null;
  /**
   * Docker's own word for what the container is doing, from
   * containers.docker_state.
   *
   * null is "not reported" -- no socket, or an agent older than the release
   * that sends it -- and every branch below treats it as saying nothing rather
   * than as saying "running". An agent that cannot see Docker leaves this page
   * exactly as it was before Docker was read at all.
   */
  dockerState?: string | null;
  /**
   * Docker's health, from containers.health.
   *
   * "none" is the commonest value on a real host and means the image defines
   * no HEALTHCHECK. It is a measurement and NOT a problem, so it changes
   * nothing here -- only "unhealthy" does.
   */
  health?: string | null;
  /**
   * How much Docker's restart counter rose across the window on screen, or
   * null where it cannot be known.
   *
   * It is the difference, not the total: this exists to explain a hole in the
   * series, and "this container has restarted 31 times since it was created"
   * does not say whether it restarted during the gap being looked at. Null
   * where the series has no restart_count at all, which is every range served
   * from a rolled-up tier -- the column lives only in the raw table.
   */
  restartsInWindow?: number | null;
}

export function deriveState({
  lastSampleMs,
  memUsed,
  memLimit,
  gap,
  now,
  hostState,
  gone = false,
  silentAfterS = SILENT_AFTER_S,
  dockerState = null,
  health = null,
  restartsInWindow = null,
  startedAtMs = null,
}: DerivedStateInput): DerivedState {
  // First, above every branch that reads the sample stream, because this one
  // says the stream STOPPED while the host kept posting -- which is the fact
  // the purge button is offered on, and the strongest thing that can be said
  // about a container that is not there.
  //
  // Above "No samples" too, which only the detail page can reach: a container
  // gone for two hours, read at the 1h range, has an empty window BECAUSE it
  // is gone, and "No samples" over a purge button says less than the button
  // does. A listing row cannot arrive here without a timestamp at all --
  // containerIsGone returns false when one does not parse and on a host whose
  // agent cannot see containers, which are the two ways a row loses it.
  //
  // A severity rather than neutral. A container that crashed at 03:00 and
  // never came back is not a settled administrative fact at 03:15; it is the
  // same problem it was at 03:04, when the row still read silent. Warning,
  // not critical, for the reason KIND_RANK gives: this is netra inferring a
  // fault from an absence, and an absence is also what a deliberate removal
  // looks like.
  if (gone) {
    return {
      kind: "gone",
      label: "gone",
      severity: "warning",
      why: "it stopped being reported while its host kept reporting; it was probably stopped or removed",
    };
  }

  // Then, above even "No samples": every branch below reads the sample
  // stream, and on a host that is not reporting there is no stream to read.
  // Neutral -- the severity belongs to the host, which carries
  // it on its own page and in its fleet row, and a second critical here would
  // count one outage twice. The host's own word is reused rather than a fifth
  // synonym invented for it.
  //
  // Below `gone` for the reason that branch gives: a container that died
  // while its host was still posting is measured, and the host going quiet
  // afterwards does not unmeasure it.
  if (hostState !== undefined && hostState.severity === "off") {
    return {
      kind: "host-down",
      label: `host ${hostState.label}`,
      severity: "neutral",
      why: "the host is off, which is expected of it, so nothing can be said about this container until it comes back",
    };
  }
  if (hostState !== undefined && hostState.severity === "critical") {
    return {
      kind: "host-down",
      label: `host ${hostState.label}`,
      severity: "neutral",
      why: "the host stopped reporting, so nothing can be said about this container until it comes back",
    };
  }

  if (lastSampleMs === null) {
    return {
      kind: "no-samples",
      label: "no samples",
      severity: "neutral",
      why: "nothing has been reported for this container in the selected range",
    };
  }

  // Quiet, but not yet long enough for the host to have noticed it missing --
  // `gone` above owns that, at GONE_AFTER_S. So this is now the narrow window
  // between three minutes of missed posts and fifteen: something that has
  // just stopped, rather than something that is not coming back. The `why`
  // no longer guesses "removed", because the state that means removed is a
  // different one.
  //
  // `now` is browser time, the sample's the hub's: without the offset a
  // browser clock a few minutes fast calls every container silent.
  const nowMs = now.getTime() + clockOffsetMs();
  const ageS = (nowMs - lastSampleMs) / 1000;
  if (ageS > silentAfterS) {
    return {
      kind: "silent",
      label: "silent",
      severity: "warning",
      why: "samples stopped arriving for this container while its host kept reporting",
    };
  }

  // Docker's own answers, and they sit HERE rather than at the top on purpose.
  //
  // Every one of them arrived on a sample, so they are exactly as fresh as the
  // sample stream is. Above this line the stream is broken -- the host is
  // gone, nothing was ever reported, the container stopped reporting -- and a
  // "healthy" from twenty minutes ago is not a fact about the container now.
  // The three branches above own those cases; this one only speaks while the
  // samples are current.
  //
  // Below this line the derivation continues as it always did, so a fleet whose
  // agents cannot read the socket is exactly as informative as it was before.
  if (dockerState === "restarting") {
    return {
      kind: "restarting",
      label: "restarting",
      severity: "critical",
      why: "Docker reports the container as restarting, which on a container that stays in this state is a crash loop",
    };
  }

  // Stuck in its healthcheck, which is a different fault from failing one.
  //
  // Below `restarting` and above `unhealthy` on purpose. A container Docker is
  // restarting reports "starting" on every fresh attempt, so the crash loop
  // must win or a looping container would read as one that is merely slow to
  // come up. And a healthcheck that has actually FAILED is worse news than one
  // that has not answered yet.
  //
  // Gated on duration, and it is the gate that makes this a state at all: the
  // word "starting" alone cannot separate a container doing what it was told
  // from one that will never be ready, and netra said nothing rather than
  // guess. With a start time it can wait STARTING_STUCK_S and then say so.
  // Absent a start time it still says nothing -- the list draws a plain badge
  // instead, which claims only that the container is not ready.
  if (
    health === "starting" &&
    startedAtMs !== null &&
    startedAtMs !== undefined &&
    (nowMs - startedAtMs) / 1000 > STARTING_STUCK_S
  ) {
    return {
      kind: "starting",
      label: "stuck starting",
      severity: "warning",
      why: "the container's HEALTHCHECK has not passed since it started, so it is not becoming ready",
    };
  }

  if (health === "unhealthy") {
    return {
      kind: "unhealthy",
      label: "unhealthy",
      severity: "critical",
      why: "the container's own HEALTHCHECK is failing; the samples below are what it is doing while it fails",
    };
  }

  if (dockerState === "paused") {
    // Neutral, not a warning. A paused container is one somebody paused, and
    // its flat charts are the consequence rather than a second problem.
    return {
      kind: "paused",
      label: "paused",
      severity: "neutral",
      why: "the container is paused, so its processes are frozen and its counters do not move",
    };
  }

  if (
    memUsed !== null &&
    memLimit !== null &&
    memLimit > 0 &&
    (memUsed / memLimit) * 100 >= MEM_PRESSURE_PCT
  ) {
    return {
      kind: "mem-pressure",
      label: "near mem_limit",
      severity: "warning",
      why: "memory is approaching the configured limit; the OOM killer acts before the limit is reached",
    };
  }

  if (gap) {
    // The one place the restart counter earns its keep. A hole in the series
    // has always LOOKED like a restart and this could never say so; now it can
    // check, and it says which of the three cases it is rather than picking
    // the likeliest.
    return {
      kind: "series-gap",
      label: "series gap",
      severity: "warning",
      why:
        restartsInWindow === null
          ? // No restart counter for this window: it lives only in the raw
            // tier, so any range answered from a rollup lands here. Same
            // wording as before the counter existed, because the same amount
            // is known.
            "a hole in the series usually means a restart, but no restart count is available for this range, so this says only that samples are missing"
          : restartsInWindow > 0
            ? `samples are missing, and Docker restarted the container ${restartsInWindow === 1 ? "once" : `${restartsInWindow} times`} in this window`
            : "samples are missing, and the container did not restart -- so the agent, the host or the hub lost them rather than the container going away",
    };
  }

  return {
    kind: "reporting",
    label: "reporting",
    severity: "ok",
    why: "samples are arriving on schedule",
  };
}

/**
 * The kinds a reader can filter a container list down to, worst first.
 *
 * `reporting` is not here and neither is `no-samples`: a filter names what is
 * WRONG, and "show me the 400 containers that are fine" is the inventory the
 * list already is. `host-down` stays despite being neutral, because "which of
 * my containers can netra not currently see" is a real question and the
 * answer is otherwise spread across however many hosts went quiet.
 *
 * `gone` sits after `silent` and not before it, which is the opposite of the
 * order deriveState tests them in. Precedence answers "what is this row",
 * where gone is the more specific fact; this answers "what does a reader
 * look at first", and there silent is the three-to-fifteen-minute window
 * where something is still happening, while gone is settled enough to have a
 * purge button on it.
 */
export const FILTERABLE_STATE_KINDS: readonly ContainerStateKind[] = [
  "unhealthy",
  "restarting",
  "starting",
  "silent",
  "gone",
  "mem-pressure",
  "series-gap",
  "paused",
  "host-down",
];

/**
 * The tile label for a kind.
 *
 * Not deriveState's own label, for one kind only: `host-down` renders as
 * "host offline", "host off" or "host never seen" depending on which host a
 * row sits on, and a counts tile spans hosts that may disagree. It says the
 * condition rather than any one row's wording.
 */
const KIND_LABEL: Record<ContainerStateKind, string> = {
  "host-down": "host not reporting",
  "no-samples": "no samples",
  gone: "gone",
  silent: "silent",
  unhealthy: "unhealthy",
  restarting: "restarting",
  starting: "stuck starting",
  paused: "paused",
  "mem-pressure": "near mem_limit",
  "series-gap": "series gap",
  reporting: "reporting",
};

export function stateKindLabel(kind: ContainerStateKind): string {
  return KIND_LABEL[kind];
}

/**
 * A kind's severity, for a counts tile that spans many rows.
 *
 * The same severity deriveState gives a row in that state -- stated once here
 * because a tile has no row to ask, not because it is a second opinion.
 */
const KIND_SEVERITY: Record<ContainerStateKind, Severity> = {
  "host-down": "neutral",
  "no-samples": "neutral",
  gone: "warning",
  silent: "warning",
  unhealthy: "critical",
  restarting: "critical",
  starting: "warning",
  paused: "neutral",
  "mem-pressure": "warning",
  "series-gap": "warning",
  reporting: "ok",
};

export function stateKindSeverity(kind: ContainerStateKind): Severity {
  return KIND_SEVERITY[kind];
}

export function isContainerStateKind(
  value: string,
): value is ContainerStateKind {
  return Object.prototype.hasOwnProperty.call(KIND_LABEL, value);
}

/**
 * Worst first, for sorting a status column.
 *
 * `host-down` ranks below the container's own troubles on purpose: it is the
 * one state that is not about this container, and a reader sorting a list by
 * status is asking which containers to look at.
 *
 * `unhealthy` and `restarting` outrank both, because they are Docker's own
 * statement about a container that is STILL being sampled, while silent and
 * gone are inferences from an absence: a failing healthcheck is a container
 * asking for attention now, and a container that stopped reporting may simply
 * have been removed on purpose.
 *
 * `silent` above `gone` for the reason FILTERABLE_STATE_KINDS gives: newly
 * quiet before long gone, whatever their precedence in the derivation.
 *
 * `paused` sits with `host-down` near the bottom for the same reason that one
 * does -- somebody paused it, so it is not a fault to go and look at.
 */
const KIND_RANK: Record<ContainerStateKind, number> = {
  unhealthy: 0,
  restarting: 1,
  starting: 2,
  silent: 3,
  gone: 4,
  "mem-pressure": 5,
  "series-gap": 6,
  paused: 7,
  "host-down": 8,
  "no-samples": 9,
  reporting: 10,
};

export function stateKindRank(kind: ContainerStateKind): number {
  return KIND_RANK[kind];
}

/**
 * The kinds that quote Docker rather than infer from the sample stream.
 *
 * The detail page captions its badge with which of the two it is, because how
 * much a reader should trust "unhealthy" and how much they should trust
 * "Series gap" are different questions -- one is the daemon's own answer, the
 * other is netra reading a shape.
 */
export const DOCKER_STATED_KINDS: ReadonlySet<ContainerStateKind> = new Set([
  "unhealthy",
  "restarting",
  "starting",
  "paused",
]);
