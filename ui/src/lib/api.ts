// Typed client for the hub's read API (internal/hub/httpapi/read.go).
//
// The SPA is served same-origin by the hub, so `credentials: "same-origin"`
// on every request is sufficient for RequireAdmin: it accepts either an
// Authorization: Bearer header or the session cookie minted from the same
// admin token, and the cookie already rides same-origin requests. Nothing
// here ever stores or sends a bearer token from browser JavaScript.

import { noteServerDate } from "./clock";

/**
 * ApiError carries the HTTP status as a field so a 401 is distinguishable
 * from a 500 by type, not by parsing a message. A later task routes 401 to
 * the login page.
 */
export class ApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** What went wrong, as a sentence for the page: an Error's message, or
 * whatever was thrown, as text. */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// --- Response types, transcribed from internal/hub/read/*.go JSON tags ---

// internal/hub/read/host.go: HostSummary
export type Host = {
  id: number;
  hostname: string;
  last_seen: string | null;
  // When the hub last took a batch, on the hub's clock; last_seen is the
  // agent's. Optional: an older hub does not send it.
  received_at?: string | null;
  // The operator said this host is not always on: silence is expected and
  // reads as "off". Optional: an older hub does not send it.
  intermittent?: boolean;
  cpu_total: number | null;
  mem_used: number | null;
  mem_total: number | null;
  // The size the machine was sold with; mem_total is what the kernel can use
  // of it. Null when the agent does not know. Print it through statedMemory()
  // in lib/host.ts, and keep every percentage on mem_total.
  memory_installed: number | null;
  uptime_s: number | null;
  // Traffic summed over the host's interfaces at its last scrape, in bytes
  // per second. A gauge, not the end of a series: read off a fetched series
  // this number changed with the RANGE the charts were drawn over, because
  // the range picks the step and the step picks the storage tier -- an
  // instantaneous rate at 1h, a five-minute average that ended a quarter of
  // an hour ago at 6h and 24h. What "now" means must not depend on how far
  // back somebody is looking.
  //
  // rx/tx here because that is what the column and /proc/net/dev call them.
  // Ingress and egress are what the labels say.
  net_rx_bytes: number | null;
  net_tx_bytes: number | null;
  // The host's systemd service counts as of its last scrape.
  //
  // Gauges rather than a count of the /units response, which is what the host
  // page used to do. That endpoint returns only the units that NEED ATTENTION
  // now, so counting it reports "0 units" for a healthy host running several
  // hundred of them. Null on a host with no systemd -- a different fact from
  // zero, which capabilities explains.
  //
  // Optional here, unlike the Go fields, for the reason `capabilities` below
  // is: every reader already handles the absent case, and the hand-built host
  // literals across the tests predate these fields.
  services_total?: number | null;
  services_failed?: number | null;
  // Names for up to three of the units behind services_failed, alphabetically
  // -- an annotation on that count, never a substitute for it. They come from
  // a different table than the count does (see read.HostSummary.FailedUnits),
  // so an empty list means the hub cannot name them, not that none failed.
  //
  // Optional for the same reason capabilities below is: the hand-built host
  // literals across the tests predate the field.
  failed_units?: string[];
  // When the OLDEST of those units entered its failed state -- systemd's own
  // timestamp, not when the hub heard about it. One timestamp for the whole
  // set: the fleet list states this as one condition per host, and a reader
  // asking how long it has been broken means the first of them.
  //
  // Null is real and common: state_ts is nullable, and a host with a count
  // and no unit rows yet has nothing to date. The list leaves its Since
  // column empty rather than substituting a plausible instant.
  failed_since?: string | null;
  // Inventory rather than a gauge, and on the list because the CPU sparkline
  // is a per-core stack: the page has to know how many logical CPUs a host
  // has before deciding to ask for one series per core.
  threads: number | null;
  // The distribution, for the mark and the words the fleet row labels a host
  // with. Optional here and NOT on the Go struct, the same convention
  // capabilities below follows: the hand-built host literals across the tests
  // predate the field, and a row that does not carry it simply draws no mark.
  os_name?: string | null;
  // What each collector reported about its own availability, verbatim. On the
  // LIST because the absences it explains are fleet-wide: a host reporting
  // `containers: no-cgroup-scopes` contributes no containers at all, so the
  // fleet's container list is short by a whole host and only this endpoint
  // can say why.
  //
  // Optional here, unlike the Go field, which is NOT NULL DEFAULT '{}'. Every
  // reader chains through it anyway, and the hand-built host literals in the
  // tests predate the field -- requiring it would mean touching each of them
  // to add {} without a single assertion changing.
  capabilities?: Record<string, string>;
  /**
   * Where the host is, verbatim as its own agent reports it -- the
   * AGENT_LOCATION, AGENT_PROVIDER and AGENT_FACILITY variables set wherever
   * the agent runs.
   *
   * On the LIST for the same reason capabilities is: it is what the fleet
   * draws under every hostname, and resolving it any other way meant fetching
   * the sites and providers tables whole and joining them by id on the client.
   *
   * Free text. `location` is "Roubaix, France" -- a place as a person writes
   * it, not a city and a country code to be recombined -- so nothing here is
   * parsed and nothing is looked up. Null is "the agent did not report one",
   * which is every host whose operator set none of the variables.
   *
   * Optional, like capabilities and for the same reason: the hand-built host
   * literals across the tests predate the fields.
   */
  location?: string | null;
  provider?: string | null;
  facility?: string | null;
  /**
   * Every mount on this host that has ever reported bytes, each with its last
   * reading and the timestamp of that reading.
   *
   * On the LIST for the same reason capabilities is: the absence it repairs
   * is fleet-wide. The Disk cell used to take its figure from the last slot
   * of the answered window, so a host switched off longer than that window
   * lost the cell entirely -- and disk fullness is the one saturation reading
   * that survives an outage intact. Filling that column from metrics would
   * mean one request per host.
   *
   * Bytes only, no series: the filesystem metric family still owns the
   * history, and the sparkline beside the figure is still drawn from it, gaps
   * and all.
   *
   * Optional, like the fields above: a response without it makes
   * currentFilesystems return null and every reader falls back to the
   * window-derived reading. An empty array is the other fact -- asked, and
   * this host has no reporting mounts.
   */
  filesystems?: Filesystem[];
};

// internal/hub/read/host.go: HostDetail (embeds HostSummary)
export type HostDetail = Host & {
  fingerprint: string | null;
  host_type: string | null;
  agent_version: string | null;
  go_version: string | null;
  kernel: string | null;
  os_name: string | null;
  arch: string | null;
  cpu_model: string | null;
  cores: number | null;
  threads: number | null;
  memory_total: number | null;

  latitude: number | null;
  longitude: number | null;
  created_at: string;

  // Restated as required rather than inherited optional: the detail endpoint
  // always sends it, and the host page reads it without chaining. The list's
  // copy is the same field -- Go declares it once, on HostSummary.
  capabilities: Record<string, string>;
};

// internal/hub/read/inventory.go: Container
export type Container = {
  id: number;
  container_key: string;
  name: string | null;
  image: string | null;
  is_agent: boolean;
  /** When this container's newest sample was taken, from the agent's clock.
   * The agent reports what is RUNNING, so a container that was removed --
   * or stopped -- simply stops appearing, and this is the only thing that
   * says so. Never null: the hub stamps it on the first upsert. */
  last_seen: string;
  /** Docker's own word: running, paused or restarting -- never "exited". The
   * agent's rows come from the cgroup walk, so a stopped container emits
   * nothing at all and its absence is what last_seen reports.
   *
   * null is "not reported": an agent with no Docker socket, or one older than
   * the release that started sending this. It must never render as a state. */
  docker_state: string | null;
  /** healthy, unhealthy, starting, or "none".
   *
   * "none" is a READING -- the image defines no HEALTHCHECK, which is true of
   * most images -- and is not the same fact as null, which is that nobody
   * could look. The two are worded differently on the page. */
  health: string | null;
  /** When docker_state was entered, not when the hub last heard about it. */
  state_since: string | null;
  /** Docker's restart counter. It resets when a container is RECREATED, and
   * container_key is the compose service rather than the id, so a decrease
   * across the history is a redeploy and an increase is a crash-restart. */
  restart_count: number | null;
  /**
   * When Docker says this container's CURRENT incarnation started, and the
   * only field here that answers "how long has it been up".
   *
   * NOT `state_since`, which is when the HUB first observed a state: for a
   * container netra met yesterday that reads as yesterday however long it had
   * actually been running.
   *
   * Uptime is `now - started_at` only while `last_seen` is current; for a row
   * that has gone quiet the honest statement is "up for at least
   * last_seen - started_at", because nothing here says it is still running.
   * That is why the wire carries an instant and not a duration -- a duration
   * would be stale by the time it was rendered.
   *
   * Null is "no agent could inspect it", the same fact `restart_count` reports
   * as null and for the same reason: they ride one inspect response. It never
   * means "just started".
   */
  started_at: string | null;
  /**
   * How many times this container restarted inside `restarts_window_seconds`,
   * SUMMED from the restart event log rather than differenced from a counter
   * (migration 0019).
   *
   * Summed, never counted: one event can carry a delta of three, because a
   * crash-looping container advances Docker's counter by more than one between
   * two observations. This is the reading that catches a container broken
   * without ever LOOKING broken -- one that dies and comes back every few
   * minutes is `running` at almost every scrape.
   *
   * Zero is a real answer: the log was read and there were none. That is not
   * the same fact as `restart_count` being null, which is nobody having looked.
   */
  restarts_window: number;
  /** Redeploys in the same window -- operator actions, not faults, and counted
   * apart so a deploy does not read as an incident. */
  recreates_window: number;
  /** When the newest restart in the window was recorded, or null for none. An
   * upper bound on an event whose `ts_source` is `observed`. */
  last_restart: string | null;
  /** The window the two counts were taken over, echoed so no client has to
   * assume the server's default. */
  restarts_window_seconds: number;
  /** Every label the daemon reported. `{}` is a container with no labels;
   * null is a container nobody could ask about. */
  labels: Record<string, string> | null;
};

// internal/hub/read/inventory.go: Filesystem
export type Filesystem = {
  id: number;
  label: string;
  mountpoint: string | null;
  device_id: number | null;
  /**
   * When the three figures below were measured. Null on a mount that has
   * never reported bytes.
   *
   * Load-bearing rather than decorative. The `filesystems` table is never
   * pruned, so a mount that stopped being reported keeps its row and its last
   * bytes forever -- and a mount frozen at 94 % outranks every live disk on
   * the host. Compared against the host's own `last_seen`, this separates
   * "the host is off, so every mount's reading is legitimately its last" from
   * "the host is talking and this one mount is not". currentFilesystems in
   * lib/host.ts is the one place that rule lives.
   */
  ts?: string | null;
  /**
   * The last reading, in bytes as measured. Fullness is used / (used + free),
   * never used / total: the gap is the root reserve, which is neither in use
   * nor allocatable. See filesystem_samples in 0001_init.sql.
   *
   * These come from filesystem_current, which has no window and no rollup lag
   * -- so unlike a figure read off the metrics grid they survive a host being
   * switched off for a month. Optional, like capabilities on Host and for the
   * same reason: the hand-built literals across the tests predate them, and a
   * response without them falls back to the window-derived reading.
   */
  total?: number | null;
  used?: number | null;
  free?: number | null;
};

// internal/hub/read/inventory.go: Address
export type Address = {
  iface: string;
  if_index: number | null;
  address: string;
  family: number;
  scope: string | null;
  vrf: string | null;
  description: string | null;
  first_seen: string;
  last_seen: string;
};

// internal/hub/read/inventory.go: Interface
//
// Named Iface rather than Interface: `interface` is a TypeScript keyword and
// a type called Interface reads as one in every import that mentions it.
export type Iface = {
  iface: string;
  if_index: number | null;
  /** The kernel's operstate verbatim -- up, down, unknown, lowerlayerdown --
   * not a bool. See HostInterface in the proto for why the agent does not
   * classify it. */
  oper_state: string | null;
  /** null, not 0, wherever the kernel has no answer: a virtual device has no
   * link speed and a down one refuses to report its. */
  speed_mbps: number | null;
  duplex: string | null;
  mtu: number | null;
  mac: string | null;
  description: string | null;
  /** Whether /sys/class/net/<iface>/device exists: a NIC on a bus rather
   * than a bond, bridge or VLAN. null from an agent older than the field or
   * a host without sysfs, which is unknown rather than virtual. */
  physical: boolean | null;
  first_seen: string;
  last_seen: string;
};

// internal/hub/read/inventory.go: Drive and DriveAttribute
//
// The attribute set is untyped on purpose, as the schema stores it: SMART
// attributes vary per drive model, so a typed field per attribute would need a
// schema change for every new drive. What an id MEANS is named in
// features/host/smart.ts, on this side, for the same reason the fleet's
// severity rules live here rather than in the hub.
export type DriveAttribute = {
  id: number;
  raw: number | null;
  /** ATA's vendor-scaled 1-253 health figure, where higher is better. Always
   * null on an NVMe row: the health log has no such scale, and the collector
   * declines to invent one. */
  normalized: number | null;
};

export type Drive = {
  device: string;
  model: string | null;
  serial: string | null;
  /** Capacity in bytes as smartctl reports it, null until a reading has
   * carried one. Format with bytes(): disks are sold decimally. */
  size_bytes: number | null;
  attributes: DriveAttribute[];
  /** When this drive's newest reading was TAKEN -- devices.last_seen. The
   * same instant the newest attribute carries, but stored rather than
   * derived, so a drive whose readings have aged out under retention still
   * has a date on it.
   *
   * devices.first_seen is not sent: it is a hub timestamp the prune uses as a
   * floor, and the two clocks side by side could read first_seen > last_seen
   * after a replayed batch. */
  last_seen: string;
};

// internal/hub/read/inventory.go: Package
export type Pkg = {
  name: string;
  version: string;
  arch: string;
  format: string;
  size_bytes: number | null;
  first_seen: string;
  last_seen: string;
  /** When the version last moved, as opposed to when the row was first
   * written or last re-emitted. */
  version_changed_at: string;
};

// internal/hub/read/inventory.go: Unit
//
// NOT an inventory: /units returns only the units that NEED ATTENTION, so a
// unit missing from the list is a unit that is fine, never a unit the host
// does not have. For "how many services does this host run", read
// Host.services_total. See internal/hub/systemdstate for the rule.
export type Unit = {
  id: number;
  unit_name: string;
  state: string | null;
  substate: string | null;
  // When the unit ENTERED this state, not when the hub last heard about it:
  // both write paths advance it only on an actual change. That is what makes
  // "failed since 03:12" mean the failure started then, rather than meaning
  // the last snapshot happened to land then.
  since: string | null;
  // State changes recorded for this unit in the last hour.
  //
  // The only thing that reveals a unit which is broken without ever LOOKING
  // broken: a service that runs a few minutes, dies and comes back is healthy
  // at nearly every scrape, and systemd never escalates it to `failed` because
  // it does not trip the start limit. See flapping() in Overview.tsx.
  restarts_1h: number;
};

// internal/hub/read/events.go: Event
export type Event = {
  // A string, not a number: the log unions three tables with three different
  // keys, and the hub prefixes each ("e:", "p:", "u:") rather than inventing
  // integers that could collide across them.
  id: string;
  host_id: number;
  hostname: string;
  ts: string;
  type: string;
  subject: string | null;
  // detail is passed through as stored; its shape is the emitting
  // collector's, not this API's.
  detail: unknown;
  /** How bad this event is, stated by the hub rather than worked out here.
   *
   * A column on `events` and a derivation on the other two branches of the
   * union -- see internal/hub/read/events.go. It is the same value alerting
   * reads, which is the point: a severity the browser computed for itself
   * could disagree with the one everything else acts on. */
  severity: EventSeverity;
};

/** The three words events.severity's CHECK constraint allows. */
export type EventSeverity = "critical" | "warning" | "info";

// internal/hub/read/conditions.go: Condition
//
// What is wrong with a host RIGHT NOW, decided by the hub rather than derived
// here. The page used to work these out from the rows it happened to have,
// which is why four of the five kinds left their onset column empty: a
// derivation has no memory of when it first became true.
export type ConditionRow = {
  id: number;
  host_id: number;
  hostname: string;
  // The kind's stable name. NOT a hand-maintained union any more -- the
  // catalogue below is what says which kinds exist, and it comes from the hub.
  kind: string;
  // A mount label for disk, a device for drive, empty for a condition about
  // the host as a whole. Finer than this page displays: collapsing a host's
  // mounts or drives into one row is a rendering decision, made in
  // fleet/conditions.ts.
  subject: string;
  severity: "warning" | "critical";
  // When this started. The column that used to be empty.
  opened_ts: string;
  // The onset is a FLOOR rather than a moment, because the hub's walk back
  // through the series hit the end of what is retained.
  opened_at_least: boolean;
  // The condition's own numbers, shaped by its kind, for the sentence the row
  // writes. Unknown for the same reason Event.detail is: its shape belongs to
  // the observer that produced it.
  detail: unknown;
  // When this condition's SUBJECT was last actually measured, for the kinds
  // that have one. Null for the host-wide kinds, whose measurement is
  // last_seen and which say so themselves.
  measured_ts: string | null;
  // The subject is present and unmeasurable: still listed, not re-read for
  // longer than its kind allows. The hub deliberately does not resolve such a
  // condition -- a hung NFS export looks exactly like an unmounted one from
  // the hub -- so the row is served, marked, and the page says the reading is
  // old rather than dropping the mount and pretending the problem ended.
  stale: boolean;
};

// internal/hub/conditions/catalogue.go: KindInfo
//
// Every kind, present or not. That is the point: a filter for a kind no host
// currently carries must still be able to name itself, or a reader who
// followed a link to a kind that has since cleared is left holding a filter
// the page cannot name.
export type ConditionKindInfo = {
  kind: string;
  label: string;
  severity: "warning" | "critical";
  // Only `disk` carries any, and only because they do double duty: the Disk
  // meter ranks a host's mounts by severity before percentage, and it has to
  // judge HEALTHY mounts, which no condition covers. Serving them is what
  // keeps the four numbers from growing back here as a second copy.
  thresholds?: {
    warn_pct: number;
    crit_pct: number;
    warn_free: number;
    crit_free: number;
  };
};

export type ConditionsResponse = {
  conditions: ConditionRow[];
  kinds: ConditionKindInfo[];
};

// internal/hub/read/tier.go: Window
export type MetricsWindow = {
  from: string;
  to: string;
};

// internal/hub/read/metrics.go: Series
export type MetricsSeries = {
  key: Record<string, string>;
  points: unknown[][];
};

// internal/hub/read/metrics.go: Result
//
// Not parsed, reshaped or normalised here -- this type just describes what
// the hub sent. Interpreting tiers and columns is lib/metrics.ts's job.
export type MetricsResponse = {
  family: string;
  tier: string;
  step_s: number;
  window: MetricsWindow;
  requested_window: MetricsWindow;
  warnings: string[];
  key_columns: string[];
  columns: string[];
  series: MetricsSeries[];
  truncated: boolean;
};

// --- Request helper ---

async function request<T>(
  path: string,
  init?: { method: string; body?: unknown },
): Promise<T> {
  const res = await fetch(path, {
    credentials: "same-origin",
    method: init?.method,
    headers:
      init?.body === undefined
        ? { Accept: "application/json" }
        : { Accept: "application/json", "Content-Type": "application/json" },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });
  // Before the status check: an error response tells the hub's time too.
  noteServerDate(res.headers.get("Date"));
  if (!res.ok) {
    let message = res.statusText;
    try {
      const body = (await res.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // Body wasn't JSON, or was empty. The status code still reaches the
      // caller either way.
    }
    throw new ApiError(res.status, message);
  }
  // A 204 carries no body at all, and res.json() on an empty body throws a
  // SyntaxError that would surface as a failed delete even though the delete
  // succeeded. DELETE /api/v1/hosts/{id} is the case.
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

// Builds a query string from params whose values may be undefined (dropped),
// an array (repeated, matching splitColumns' ?columns=a&columns=b form), or
// a scalar (stringified). Nothing here validates or reformats a value --
// the query is passed through to the hub verbatim.
function toQueryString(params: Record<string, unknown>): string {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const v of value) usp.append(key, String(v));
    } else {
      usp.append(key, String(value));
    }
  }
  const qs = usp.toString();
  return qs ? `?${qs}` : "";
}

// --- Endpoints ---

export function getHosts(): Promise<Host[]> {
  return request<Host[]>("/api/v1/hosts");
}

export function getHost(id: number | string): Promise<HostDetail> {
  return request<HostDetail>(`/api/v1/hosts/${id}`);
}

export function getContainers(id: number | string): Promise<Container[]> {
  return request<Container[]>(`/api/v1/hosts/${id}/containers`);
}

export function getFilesystems(id: number | string): Promise<Filesystem[]> {
  return request<Filesystem[]>(`/api/v1/hosts/${id}/filesystems`);
}

export function getAddresses(id: number | string): Promise<Address[]> {
  return request<Address[]>(`/api/v1/hosts/${id}/addresses`);
}

export function getInterfaces(id: number | string): Promise<Iface[]> {
  return request<Iface[]>(`/api/v1/hosts/${id}/interfaces`);
}

export function getDrives(id: number | string): Promise<Drive[]> {
  return request<Drive[]>(`/api/v1/hosts/${id}/drives`);
}

/** One device in an array (read.MdMember). slot is absent for a spare or a
 * failed member: it holds no position. */
export interface MdMember {
  device: string;
  /** Comma-separated sysfs states: in_sync, faulty, spare, write_mostly... */
  state: string;
  slot?: number;
}

/** One md array as its agent last reported it (read.MdArray). */
export interface MdArray {
  name: string;
  level: string;
  raid_disks: number;
  degraded: number;
  /** array_state, as the kernel spells it. */
  state: string;
  /** idle, check, repair, resync, recover, reshape, frozen. */
  sync_action: string;
  /** 0-1 while a sync runs, else null. */
  progress: number | null;
  speed_bps: number | null;
  /** Seconds left at the current speed. */
  eta_s: number | null;
  mismatch_cnt: number | null;
  members: MdMember[];
  ts: string;
  /** Not reported for a while: the figures are as of `ts`, not now. */
  stale: boolean;
  /** The newest sync the hub has seen, running or ended. Absent from a hub
   * older than the field. */
  last_sync?: MdSync | null;
}

/** One md sync of an array: a check, repair, resync, recover or reshape. */
export interface MdSync {
  name: string;
  /** md's own word: check, repair, resync, recover, reshape. */
  action: string;
  started_at: string;
  /** Null while it runs. */
  ended_at: string | null;
  /** 0-1 at the latest reading: where it stands, or where it stopped. */
  progress: number | null;
  /** Whether it ran to its end; null while it runs. */
  completed: boolean | null;
  /** What the kernel counted, once ended, over every slice of a check run
   * in slices. Null for a sync that counts none. */
  mismatch_cnt: number | null;
  /** Seconds md spent on it, its slices added up. */
  active_s: number;
}

export function getArrays(id: number | string): Promise<MdArray[]> {
  return request<MdArray[]>(`/api/v1/hosts/${id}/arrays`);
}

/** The md syncs over [from, to], with each array's last finished check
 * before from: the mismatch count the window opens on. */
export function getArraySyncs(
  id: number | string,
  from: string,
  to: string,
): Promise<MdSync[]> {
  const q = new URLSearchParams({ from, to });
  return request<MdSync[]>(`/api/v1/hosts/${id}/arrays/syncs?${q}`);
}

export function getPackages(id: number | string): Promise<Pkg[]> {
  return request<Pkg[]>(`/api/v1/hosts/${id}/packages`);
}

export function getUnits(id: number | string): Promise<Unit[]> {
  return request<Unit[]>(`/api/v1/hosts/${id}/units`);
}

// Everything currently wrong with the fleet, plus the vocabulary for it.
//
// No parameters, and that is deliberate rather than an omission: the counts
// line above the host list states how many hosts carry each kind, so it needs
// every open condition in order to count them. A server-side ?attn= would hand
// back a subset that cannot produce its own counts. It is cheap because open
// conditions are bounded by what is actually wrong, not by fleet size.
export function getConditions(): Promise<ConditionsResponse> {
  return request<ConditionsResponse>("/api/v1/conditions");
}

// https://<PUBLIC_FQDN> as the hub itself has it, or "" when PUBLIC_FQDN is unset. The
// browser reaches the hub on loopback, so window.location says nothing about
// the name agents post to; only the hub knows it, and the setup command is
// wrong without it.
//
// notify_channels names the notification channels ("channel 1 (smtp)"),
// empty when BACKEND_NOTIFY_URLS is; notify_timeout_s is how long a test may
// take. The hub serves this SPA, so the two always come together.
export type HubConfig = {
  hub_url: string;
  notify_channels: string[];
  notify_timeout_s: number;
};

export function getConfig(): Promise<HubConfig> {
  return request<HubConfig>("/api/v1/config");
}

/** Who is logged in; "admin" for a session minted from the admin token, ""
 * when the identity provider sent nothing but an id. */
export type Me = { name: string };

export function getMe(): Promise<Me> {
  return request<Me>("/api/v1/me");
}

/** One channel's answer to a test notification. error is the channel's own
 * reason, scrubbed of credentials by the hub. */
export type NotifyDelivery = { channel: string; ok: boolean; error?: string };

/** Sends a test message through every configured channel. 200 with each
 * channel's result even when they failed; 409 when notifications are off or
 * a test is already in flight. Can take up to notify_timeout_s. */
export function testNotify(): Promise<NotifyDelivery[]> {
  return request<NotifyDelivery[]>("/api/v1/notify/test", { method: "POST" });
}

/** A read-only API token as the hub lists it, never with its secret: prefix
 * is all of that it keeps. expires_at is null for one that never expires,
 * last_used_at for one that was never used. */
export type ApiToken = {
  id: number;
  name: string;
  prefix: string;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
};

/** Every API token, newest first, expired ones included. */
export async function getApiTokens(): Promise<ApiToken[]> {
  const { tokens } = await request<{ tokens: ApiToken[] }>(
    "/api/v1/settings/tokens",
  );
  return tokens;
}

/** Mints a token; expiresInDays 0 never expires. This answer is the only one
 * that ever holds the secret: the hub stores its hash. */
export function createApiToken(
  name: string,
  expiresInDays: 0 | 30 | 90,
): Promise<{ token: ApiToken; secret: string }> {
  return request<{ token: ApiToken; secret: string }>(
    "/api/v1/settings/tokens",
    { method: "POST", body: { name, expiresInDays } },
  );
}

/** Revokes a token: its next request is a 401. */
export function deleteApiToken(id: number): Promise<void> {
  return request<void>(`/api/v1/settings/tokens/${id}`, { method: "DELETE" });
}

// The token is returned exactly once, at creation and at each rotation, and
// is never readable again: the hub stores only its hash
// (internal/hub/admin). A UI that loses it can only rotate, never recover.
export type CreatedHost = {
  id: number;
  hostname: string;
  last_seen: string | null;
  token: string;
};

export function createHost(hostname: string): Promise<CreatedHost> {
  return request<CreatedHost>("/api/v1/hosts", {
    method: "POST",
    body: { hostname },
  });
}

// Only the name: a rename changes nothing else, and the full Host shape here
// would read as a live host's gauges that the response does not carry.
export function renameHost(
  id: number | string,
  hostname: string,
): Promise<{ id: number; hostname: string }> {
  return request<{ id: number; hostname: string }>(`/api/v1/hosts/${id}`, {
    method: "PATCH",
    body: { hostname },
  });
}

// Only the flag, for the same reason: neither edit can overwrite the other.
export function setHostIntermittent(
  id: number | string,
  intermittent: boolean,
): Promise<{ id: number; hostname: string; intermittent: boolean }> {
  return request<{ id: number; hostname: string; intermittent: boolean }>(
    `/api/v1/hosts/${id}`,
    { method: "PATCH", body: { intermittent } },
  );
}

export function rotateHostToken(
  id: number | string,
): Promise<{ id: number; token: string }> {
  return request<{ id: number; token: string }>(`/api/v1/hosts/${id}/token`, {
    method: "POST",
  });
}

export function deleteHost(id: number | string): Promise<void> {
  return request<void>(`/api/v1/hosts/${id}`, { method: "DELETE" });
}

/**
 * Removes one container from a host's inventory, its stored samples with it.
 *
 * The operator's answer to a row for a container that was removed on the
 * host: nothing on the wire says a container is gone -- it just stops being
 * reported, exactly as a stopped one does -- so netra cannot delete the row
 * on its own without also deleting the history of everything that merely
 * paused.
 */
export function purgeContainer(
  hostId: number | string,
  containerId: number | string,
): Promise<void> {
  return request<void>(`/api/v1/hosts/${hostId}/containers/${containerId}`, {
    method: "DELETE",
  });
}

// internal/hub/httpapi/mutes.go: muteJSON
//
// A mute silences notifications for a host, for one kind on it -- a condition
// kind (disk, silent, ...) or an event type (disk_error, ...) -- or for one
// subject of that kind: one alert.
export type Mute = {
  id: number;
  host_id: number;
  hostname: string;
  // "" mutes the whole host.
  kind: string;
  // null covers every subject of the kind; "" is the subject a host-wide
  // condition such as silent has.
  subject: string | null;
  // Lasts until the condition open when it was set resolves.
  until_resolved: boolean;
  // null lasts until lifted (or until resolved, above).
  until: string | null;
  note: string;
  created: string;
};

// What createMute sends. minutes 0 without until_resolved mutes until lifted.
export type NewMute = {
  host_id: number;
  kind: string;
  subject?: string | null;
  until_resolved?: boolean;
  minutes: number;
  note?: string;
};

// Every mute in force, or one host's when hostId is given.
export function getMutes(hostId?: number): Promise<Mute[]> {
  return request<Mute[]>(`/api/v1/mutes${toQueryString({ host: hostId })}`);
}

export function createMute(mute: NewMute): Promise<Mute> {
  return request<Mute>("/api/v1/mutes", { method: "POST", body: mute });
}

export function deleteMute(id: number): Promise<void> {
  return request<void>(`/api/v1/mutes/${id}`, { method: "DELETE" });
}

// EventsParams mirrors internal/hub/httpapi/read.go's events() query
// parsing: host, since, until, type, limit. since/until accept RFC 3339 or
// unix milliseconds, matching parseTime.
export type EventsParams = {
  host?: number | string;
  since?: string;
  until?: string;
  type?: string;
  limit?: number;
};

export function getEvents(params: EventsParams = {}): Promise<Event[]> {
  return request<Event[]>(`/api/v1/events${toQueryString(params)}`);
}

// MetricsParams mirrors internal/hub/httpapi/read.go's metrics() query
// parsing: family, from, to, step, columns, key. from/to accept RFC 3339 or
// unix milliseconds, matching parseTime; step is a Go duration string such as
// "60s", "5m" or "1h", matching parseStep. key narrows a family keyed on one
// component (a container, a core, an interface) to that one series.
export type MetricsParams = {
  family: string;
  from?: string;
  to?: string;
  step?: string;
  columns?: string[];
  key?: string;
};

export function getMetrics(
  hostId: number | string,
  params: MetricsParams,
): Promise<MetricsResponse> {
  return request<MetricsResponse>(
    `/api/v1/hosts/${hostId}/metrics${toQueryString(params)}`,
  );
}

// internal/hub/read/metrics.go: FleetResult
//
// Everything above `hosts` is shared by every host in the answer, because the
// tier is chosen from the family and the step and never from the data. That is
// what makes the split below sound.
type FleetMetricsResponse = Omit<MetricsResponse, "series"> & {
  hosts: { host_id: number; series: MetricsSeries[] }[];
};

/**
 * One family, one window, every host named -- the fleet form of getMetrics.
 *
 * Returns a Map of the SAME MetricsResponse shape the per-host call returns,
 * one entry per host, by re-attaching the shared header to each host's series.
 * That is the point of the split: every reader downstream -- griddedValues,
 * seriesOnGrid, memoryBands, perCoreBands, containerTrends -- keeps taking a
 * MetricsResponse and does not learn that the fleet page now asks once instead
 * of N times.
 *
 * A host that reported nothing comes back with an empty `series`, never a
 * missing entry, so a caller can tell silence from an unanswered request.
 */
export async function getFleetMetrics(
  hostIds: readonly (number | string)[],
  // No key: the fleet route does not read one, and every series would come
  // back to a caller expecting one.
  params: Omit<MetricsParams, "key">,
): Promise<Map<number, MetricsResponse>> {
  const res = await request<FleetMetricsResponse>(
    `/api/v1/metrics${toQueryString({ ...params, hosts: hostIds.join(",") })}`,
  );
  const { hosts, ...header } = res;
  return new Map(
    hosts.map((host) => [host.host_id, { ...header, series: host.series }]),
  );
}

// internal/hub/read/inventory.go: FleetContainersResult
type FleetContainersResponse = {
  hosts: { host_id: number; containers: Container[] }[];
};

/**
 * Every named host's containers in one request -- the fleet form of
 * getContainers, and the same trade getFleetMetrics made.
 *
 * The overview drew one row per container across the whole fleet and fetched
 * that list one host at a time, so a five-host fleet spent five requests a
 * minute, every minute, on a listing one WHERE clause answers. It was the last
 * call on the page that grew with the fleet.
 *
 * Returns a Map keyed by host id, holding exactly the Container[] the per-host
 * call returns, so every reader downstream is untouched and never learns how
 * the list was fetched.
 *
 * A host running no containers comes back with an empty array rather than a
 * missing entry -- the same guarantee getFleetMetrics gives for series, and the
 * one that lets a caller tell "runs none" from "never asked".
 */
export async function getFleetContainers(
  hostIds: readonly (number | string)[],
): Promise<Map<number, Container[]>> {
  // No hosts, no question -- the guard fetchFleetTrends and
  // fetchFleetContainerTrends already make before asking /api/v1/metrics.
  // Without it an empty list joins to "", toQueryString keeps the empty value
  // rather than dropping it, and parseHostIDs rejects `?hosts=` with a 400 --
  // so an empty fleet with the overview open would put one guaranteed-400
  // request on the hub every poll tick, forever, and the page's catch would
  // hide it.
  if (hostIds.length === 0) return new Map();

  const res = await request<FleetContainersResponse>(
    `/api/v1/containers${toQueryString({ hosts: hostIds.join(",") })}`,
  );
  return new Map(res.hosts.map((host) => [host.host_id, host.containers]));
}
