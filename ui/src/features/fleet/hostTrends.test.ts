import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  buildRows,
  fetchFleetTrends,
  fullestFilesystem,
  hostTrendsFrom,
  trafficSeries,
  type HostTrends,
} from "./hostTrends";
import * as api from "../../lib/api";
import type { Filesystem, Host, MetricsResponse } from "../../lib/api";

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof api>("../../lib/api");
  return { ...actual, getFleetMetrics: vi.fn() };
});

const getFleetMetrics = vi.mocked(api.getFleetMetrics);

function response(over: Partial<MetricsResponse>): MetricsResponse {
  return {
    family: "host",
    tier: "raw",
    step_s: 3600,
    window: { from: "2026-08-10T00:00:00Z", to: "2026-08-10T03:00:00Z" },
    requested_window: {
      from: "2026-08-10T00:00:00Z",
      to: "2026-08-10T03:00:00Z",
    },
    warnings: [],
    key_columns: [],
    columns: [],
    series: [],
    truncated: false,
    ...over,
  } as MetricsResponse;
}

// The hub's own disk thresholds, as the conditions catalogue serves them.
// fullestFilesystem ranks a host's mounts by severity before percentage, so it
// needs them -- and taking them as an argument rather than writing 90 and 95
// here is what stopped this file carrying a second copy of the rule.
const THRESHOLDS = {
  warnPct: 90,
  critPct: 95,
  warnFree: 100 * 1024 ** 3,
  critFree: 20 * 1024 ** 3,
};

const t0 = Date.parse("2026-08-10T00:00:00Z");
const hour = 3_600_000;
// The window's FINAL bucket. A filesystem's fullness is read there rather
// than from the last value the series happens to hold, so a fixture that
// means "this disk is 88 % full now" has to say it in the bucket that is now
// -- t0 is three hours of window away and means "it was, once".
const tNow = t0 + 2 * hour;

beforeEach(() => {
  vi.clearAllMocks();
});

/** One host's trends, from whichever families the test answers. */
function trendsFrom(
  byFamily: Record<string, MetricsResponse | null>,
): HostTrends {
  const answer = (family: string) =>
    family in byFamily ? byFamily[family]! : response({});
  return hostTrendsFrom(answer("host"), answer("net"), answer("filesystem"));
}

describe("hostTrendsFrom", () => {
  // The rolled-up tiers carry cpu_total under a suffixed name.
  it("reads cpu_total whichever tier answered", () => {
    const trends = trendsFrom({
      host: response({
        tier: "5m",
        columns: ["cpu_total_avg"],
        series: [{ key: {}, points: [[t0, 30]] }],
      }),
    });

    expect(trends.reporting[0]).toBe(30);
  });

  // The Memory cell's silhouette is mem_used -- MemTotal minus MemAvailable,
  // the quantity its printed percentage is a gauge of -- and never "not
  // free", which on a caching host stands near the ceiling while the figure
  // says 30%.
  it("carries mem_used as its own series for the memory silhouette", () => {
    const trends = trendsFrom({
      host: response({
        columns: ["mem_total", "mem_free", "mem_used"],
        series: [
          {
            key: {},
            points: [
              [t0, 1000, 200, 300],
              [t0 + hour, 1000, 100, 350],
            ],
          },
        ],
      }),
    });

    // The third bucket is the window's last hour, which no sample landed in.
    expect(trends.memUsed).toEqual([300, 350, null]);
  });

  // A host's traffic is the sum over its interfaces, and a null in any of
  // them makes the bucket's total unknowable rather than smaller. Counting
  // it as zero would draw a dip that never happened.
  it("sums traffic across interfaces, and keeps a gap a gap", () => {
    const trends = trendsFrom({
      net: response({
        key_columns: ["iface"],
        columns: ["rx_bytes", "tx_bytes"],
        series: [
          {
            key: { iface: "eth0" },
            points: [
              [t0, 100, 10],
              [t0 + hour, 200, 20],
              [t0 + 2 * hour, null, 30],
            ],
          },
          {
            key: { iface: "wlan0" },
            points: [
              [t0, 5, 1],
              [t0 + hour, 5, 1],
              [t0 + 2 * hour, 5, 1],
            ],
          },
        ],
      }),
    });

    expect(trends.rx).toEqual([105, 205, null]);
    expect(trends.tx).toEqual([11, 21, 31]);
  });

  // used / (used + free) is df's Use%, which is the number the operator has
  // already seen over SSH. used / total is not: total includes the root
  // reserve, so it reports a full disk as less full than df does.
  it("picks the fullest filesystem by df's own percentage", () => {
    const trends = trendsFrom({
      filesystem: response({
        key_columns: ["filesystem"],
        columns: ["used", "free", "total"],
        series: [
          { key: { filesystem: "root" }, points: [[tNow, 68, 32, 110]] },
          { key: { filesystem: "data" }, points: [[tNow, 88, 12, 110]] },
          { key: { filesystem: "boot" }, points: [[tNow, 10, 90, 110]] },
        ],
      }),
    });

    expect(fullestFilesystem(trends.filesystem, null, THRESHOLDS)).toEqual({
      mount: "data",
      pct: 88,
      // Carried through beside the percentage: the condition rule needs the
      // bytes, not only the ratio.
      free: 12,
      // The winner's OWN Use%, not root's and not an average across the
      // three: the cell draws this line under the percentage beside it. The
      // buckets before the one reading are gaps, not a climb from zero.
      series: [null, null, 88],
      // null on this path: the figure came off the window, not the hub's
      // stored gauge, so there is no reading timestamp to date it by.
      asOf: null,
      // Under the 90% the hub warns from, however little is left.
      severity: null,
      thresholds: THRESHOLDS,
    });
  });

  // Highest percentage is the wrong pick once a percentage no longer decides
  // anything on its own: the array is fuller but has 674 GB left, the root is
  // a hair behind it and nearly out. Naming the array would leave the row
  // with nothing to say while the disk that is actually filling went unnamed.
  it("names the mount worth acting on, not the biggest percentage", () => {
    const GB = 1024 ** 3;
    const trends = trendsFrom({
      filesystem: response({
        key_columns: ["filesystem", "mountpoint"],
        columns: ["used", "free", "total"],
        series: [
          {
            key: { filesystem: "ark", mountpoint: "/mnt/ark" },
            points: [[tNow, 6126 * GB, 674 * GB, 6800 * GB]],
          },
          {
            key: { filesystem: "root", mountpoint: "/" },
            points: [[tNow, 18 * GB, 2 * GB, 21 * GB]],
          },
        ],
      }),
    });

    expect(fullestFilesystem(trends.filesystem, null, THRESHOLDS)?.mount).toBe(
      "/",
    );
  });

  // A filesystem is named to an operator by its mount point -- the thing they
  // would type into df -- and by its label only when there is no mount point
  // to use. The label is an identifier; on a containerised agent it is derived
  // from the marker file the agent measures through, not from the host.
  it("names a filesystem by its mount point, falling back to the label", () => {
    const trends = trendsFrom({
      filesystem: response({
        key_columns: ["filesystem", "mountpoint"],
        columns: ["used", "free", "total"],
        series: [
          {
            key: { filesystem: "ark", mountpoint: "/mnt/ark" },
            points: [[tNow, 94, 6, 110]],
          },
          {
            key: { filesystem: "root", mountpoint: "" },
            points: [[tNow, 10, 90, 110]],
          },
        ],
      }),
    });

    expect(fullestFilesystem(trends.filesystem, null, THRESHOLDS)?.mount).toBe(
      "/mnt/ark",
    );
  });

  // This cell reports the MAXIMUM, so a filesystem that stopped being
  // measured is not merely a stale row here -- it is one that WINS. The disk
  // frozen at 94 % the moment its agent was upgraded outranked every live
  // filesystem on the host, and the fleet said 94 % for a box whose real
  // disks were at 20 %, naming a mount nothing measures any more.
  it("ignores a filesystem that stopped reporting when picking the fullest", () => {
    const trends = trendsFrom({
      filesystem: response({
        key_columns: ["filesystem", "mountpoint"],
        columns: ["used", "free", "total"],
        series: [
          {
            // Retired: a reading in the first bucket and nothing since.
            key: { filesystem: "/netra/fs/ark", mountpoint: "" },
            points: [[t0, 94, 6, 110]],
          },
          {
            key: { filesystem: "ark", mountpoint: "/mnt/ark" },
            points: [[tNow, 20, 80, 110]],
          },
        ],
      }),
    });

    expect(fullestFilesystem(trends.filesystem, null, THRESHOLDS)).toEqual({
      mount: "/mnt/ark",
      pct: 20,
      free: 80,
      // The LIVE mount's series, holes and all -- the retired one at 94 %
      // does not win the line any more than it wins the figure, and the two
      // empty buckets before this host started reporting stay null rather
      // than becoming a climb from zero.
      series: [null, null, 20],
      asOf: null,
      severity: null,
      thresholds: THRESHOLDS,
    });
  });

  // The onset tests moved to the hub with the walk itself: the compound rule
  // rather than a bare percentage, the floor when the window runs out, the
  // real crossing when a reading below the line is inside it, and a gap that
  // must not restart the clock. See TestIntegrationDiskOnset* in
  // internal/hub/store/conditionscan_integration_test.go.
  //
  // Deleted rather than kept, because the thing they tested is gone from this
  // file: the walk was bounded by the range the reader had picked, so the same
  // disk answered "since 14:02" on one range and "over 24 h" on another. The
  // hub walks raw samples once, when the condition opens.

  // Never a zero-percent meter: an empty green bar says the disks were
  // measured and are empty.
  it("reports no fullest filesystem rather than an empty meter", () => {
    const trends = trendsFrom({
      filesystem: response({ columns: [], series: [] }),
    });
    expect(fullestFilesystem(trends.filesystem, null, THRESHOLDS)).toBeNull();
  });

  // One family the hub cannot answer costs that column, not the row: a
  // failed filesystem call must still leave the CPU sparkline drawn.
  it("keeps the families that answered when one fails", () => {
    const trends = trendsFrom({
      host: response({
        columns: ["cpu_total"],
        series: [{ key: {}, points: [[t0, 30]] }],
      }),
      filesystem: null,
    });

    expect(trends.reporting[0]).toBe(30);
    expect(fullestFilesystem(trends.filesystem, null, THRESHOLDS)).toBeNull();
  });
});

// The fleet form, which is what the page calls: one request per family answers
// every host.
describe("fetchFleetTrends", () => {
  /** Answers each family with the same response for every host asked about. */
  function serveFleet(byFamily: Record<string, MetricsResponse | Error>) {
    getFleetMetrics.mockImplementation(async (ids, params) => {
      const answer = byFamily[params.family];
      if (answer instanceof Error) throw answer;
      const res = answer ?? response({});
      return new Map(ids.map((id) => [Number(id), res]));
    });
  }

  it("asks each family once for the whole fleet", async () => {
    serveFleet({});

    await fetchFleetTrends(
      [{ id: 1 }, { id: 2 }],
      "24h",
      new Date("2026-08-11T12:00:00Z"),
    );

    // Three families, three calls -- not three per host.
    const families = getFleetMetrics.mock.calls.map((c) => c[1].family).sort();
    expect(families).toEqual(["filesystem", "host", "net"]);
    for (const call of getFleetMetrics.mock.calls) {
      expect(call[0]).toEqual([1, 2]);
      expect(call[1].from).toBe("2026-08-10T12:00:00.000Z");
      expect(call[1].to).toBe("2026-08-11T12:00:00.000Z");
      expect(call[1].step).toBe("5m");
    }
  });

  // Narrowed, and this is the test that says so. family=host carries 71 value
  // columns at raw and 101 at 5m; a fleet row reads two of them. Unnarrowed,
  // a 24h render moved an order of magnitude more numbers than it drew.
  it("asks only for the columns it draws", async () => {
    serveFleet({});

    await fetchFleetTrends([{ id: 1 }], "24h");

    const host = getFleetMetrics.mock.calls.find(
      (c) => c[1].family === "host",
    )?.[1];
    // BASE names, never a tier's suffixed ones: the hub expands each to the
    // aggregates the answering tier carries, and naming a suffix here would
    // pin the request to one tier and 400 at every other range.
    expect(host?.columns).toEqual(["cpu_total", "mem_used"]);
  });

  // Failure isolation moved with the fan-out: it used to be per host, and it
  // is now per family. Either way the page draws what it has.
  it("loses one column rather than the fleet when a family fails", async () => {
    serveFleet({
      net: new Error("boom"),
      host: response({
        columns: ["cpu_total"],
        series: [{ key: {}, points: [[t0, 12]] }],
      }),
    });

    const trends = await fetchFleetTrends([{ id: 1 }], "1h");

    expect(trends.get(1)?.rx).toEqual([]);
    expect(trends.get(1)?.reporting.length).toBeGreaterThan(0);
  });

  it("asks nothing at all for an empty fleet", async () => {
    serveFleet({});

    const trends = await fetchFleetTrends([], "24h");

    expect(trends.size).toBe(0);
    expect(getFleetMetrics).not.toHaveBeenCalled();
  });
});

describe("buildRows", () => {
  const host: Host = {
    id: 1,
    hostname: "web-01",
    last_seen: null,
    cpu_total: null,
    mem_used: null,
    mem_total: null,
    memory_installed: null,
    uptime_s: null,
    net_rx_bytes: null,
    net_tx_bytes: null,
    threads: null,
    location: "Roubaix, France",
  };
  // Nothing is joined any more: the location rides the host, so this takes
  // the host list and the trends and nothing else.
  it("carries the host through untouched", () => {
    const rows = buildRows([host], new Map());

    expect(rows[0]!.hostname).toBe(host.hostname);
    expect(rows[0]!.location).toBe("Roubaix, France");
  });

  // A host whose trends have not arrived yet must render as gaps and absent
  // markers, never as zeroes: not fetched is not the same as measured zero.
  it("leaves a host without trends empty rather than at zero", () => {
    const rows = buildRows([host], new Map());

    expect(rows[0]!.reporting).toEqual([]);
    expect(rows[0]!.rx).toEqual([]);
    expect(rows[0]!.fullest).toBeNull();
  });

  it("carries a host's trends onto its row", () => {
    const trends: HostTrends = {
      window: null,
      reporting: [1, 2],
      memUsed: [3e9, 4e9],
      rx: [10],
      tx: [20],
      rxPeak: [],
      txPeak: [],
      filesystem: null,
    };

    const rows = buildRows([host], new Map([[1, trends]]));

    expect(rows[0]!.reporting).toEqual(trends.reporting);
    expect(rows[0]!.memUsed).toEqual(trends.memUsed);
    // fullest is REDUCED here rather than carried: it needs the host as well
    // as the trends. With neither a response nor a stored gauge there is no
    // fullest mount, which is the same null the cell has always drawn nothing
    // for.
    expect(rows[0]!.fullest).toBeNull();
  });
});

describe("trafficSeries", () => {
  // A rolled-up response, where the mean and the peak are separate columns.
  // Two interfaces, so the sum is a real sum.
  function rolledUp(): MetricsResponse {
    const at = (i: number) => Date.parse(`2026-08-10T00:0${i}:00Z`);
    const iso = (i: number) => `2026-08-10T00:0${i}:00Z`;
    return {
      family: "net",
      tier: "5m",
      step_s: 60,
      // `to` is the LEFT EDGE of the newest bucket, not one step past it: the
      // hub's SQL is `bucket <= $3` against a `to` that planQuery has already
      // put on a bucket boundary, so a three-bucket answer spans from..to
      // inclusive. seriesOnGrid counts its slots the same way, and a fixture
      // written half-open here would be asserting against a response shape
      // the hub does not send.
      window: { from: iso(0), to: iso(2) },
      requested_window: { from: iso(0), to: iso(3) },
      warnings: [],
      key_columns: ["iface"],
      columns: ["rx_bytes", "rx_bytes_max", "tx_bytes", "tx_bytes_max"],
      series: [
        {
          key: { iface: "eth0" },
          points: [
            [at(0), 10, 100, 1, 10],
            [at(1), 20, 200, 2, 20],
            [at(2), 30, 300, 3, 30],
          ],
        },
        {
          key: { iface: "eth1" },
          points: [
            [at(0), 1, 5, 1, 2],
            [at(1), 2, 6, 2, 4],
            [at(2), 3, 7, 3, 6],
          ],
        },
      ],
      truncated: false,
    } as unknown as MetricsResponse;
  }

  // The raw tier has no _max peer at all: the sample IS its own peak.
  function raw(): MetricsResponse {
    const at = (i: number) => Date.parse(`2026-08-10T00:0${i}:00Z`);
    const iso = (i: number) => `2026-08-10T00:0${i}:00Z`;
    return {
      family: "net",
      tier: "raw",
      step_s: 60,
      window: { from: iso(0), to: iso(3) },
      requested_window: { from: iso(0), to: iso(3) },
      warnings: [],
      key_columns: ["iface"],
      columns: ["rx_bytes", "tx_bytes"],
      series: [
        {
          key: { iface: "eth0" },
          points: [
            [at(0), 10, 1],
            [at(1), 20, 2],
            [at(2), 30, 3],
          ],
        },
      ],
      truncated: false,
    } as unknown as MetricsResponse;
  }

  it("draws the bucket mean, with the peak kept aside", () => {
    // Given a rolled-up response where the two columns differ
    const t = trafficSeries(rolledUp());

    // Then the DRAWN pair is the sum of the means -- Observium's
    // `DEF ... AVERAGE`. Reading the peak here and folding columns to their
    // peak as well compounds into a ceiling several times the real one, and
    // everything under it drops below a pixel.
    expect(t.rx).toEqual([11, 22, 33]);
    // The peak is still read, for the envelope behind the mean.
    expect(t.rxPeak).toEqual([105, 206, 307]);
  });

  it("has no separate peak at the raw tier", () => {
    // peakBase() falls back to the bare column there, so the two series
    // would be the same numbers and an envelope drawn on its own line is
    // ink for nothing.
    const t = trafficSeries(raw());
    expect(t.rx).toEqual([10, 20, 30]);
    expect(t.rxPeak).toEqual([]);
  });
});

// The disk gauge, which is the one reading on a fleet row that survives its
// host being switched off. The bug: a NAS powered down overnight lost its
// whole Disk cell -- chart included -- while CPU and Memory beside it kept
// their history and dropped only their now-bar. See fullestFilesystem.
describe("the disk reading on a host that is not permanently up", () => {
  const at = "2026-08-10T02:00:00Z";

  const gauge = (
    over: Partial<Filesystem> & { label: string },
  ): Filesystem => ({
    id: 1,
    mountpoint: `/mnt/${over.label}`,
    device_id: null,
    ts: at,
    total: 100,
    used: 90,
    free: 10,
    ...over,
  });

  const hostFixture: Host = {
    id: 1,
    hostname: "nas",
    last_seen: at,
    cpu_total: null,
    mem_used: null,
    mem_total: null,
    memory_installed: null,
    uptime_s: null,
    net_rx_bytes: null,
    net_tx_bytes: null,
    threads: null,
  };

  const trendsWith = (filesystem: MetricsResponse | null): HostTrends => ({
    window: null,
    reporting: [],
    memUsed: [],
    rx: [],
    tx: [],
    rxPeak: [],
    txPeak: [],
    filesystem,
  });

  // A window with nothing in it at all: the host has been off longer than the
  // fleet's 24 h range is wide, so there is no bucket to read and no line to
  // draw. The reading survives anyway, because it does not come from here.
  it("reads a host that has been off longer than the window is wide", () => {
    const empty = response({
      family: "filesystem",
      key_columns: ["filesystem"],
      columns: ["used", "free"],
      series: [],
    });

    const got = fullestFilesystem(
      empty,
      [gauge({ label: "pool", used: 87, free: 13 })],
      THRESHOLDS,
    );

    expect(got?.mount).toBe("/mnt/pool");
    expect(got?.pct).toBe(87);
    expect(got?.free).toBe(13);
    expect(got?.asOf).toBe(at);
    // No line, and empty rather than a row of zeroes: the cell draws the
    // reading alone, the way it draws a chart alone for a mount with history
    // and no gauge.
    expect(got?.series).toEqual([]);
  });

  // A FUSE filesystem reporting more free blocks than it has: nothing to rank.
  it("skips a mount whose capacity underflowed", () => {
    const got = fullestFilesystem(
      null,
      [
        gauge({ label: "fuse", used: -10, free: 5 }),
        gauge({ label: "pool", used: 87, free: 13 }),
      ],
      THRESHOLDS,
    );

    expect(got?.mount).toBe("/mnt/pool");
  });

  // The commoner case, and the one the reader sees: off since this morning,
  // so the window holds the shape up to the moment it stopped. The line keeps
  // its gap and the bar keeps the last figure.
  it("draws the window's line under a reading the window no longer reaches", () => {
    const partial = response({
      family: "filesystem",
      key_columns: ["filesystem", "mountpoint"],
      columns: ["used", "free"],
      series: [
        {
          key: { filesystem: "pool", mountpoint: "/mnt/pool" },
          points: [[t0, 80, 20]],
        },
      ],
    });

    const got = fullestFilesystem(
      partial,
      [gauge({ label: "pool", used: 87, free: 13 })],
      THRESHOLDS,
    );

    expect(got?.pct).toBe(87);
    // The line is the window's, gaps and all -- the two buckets after the
    // host went quiet stay null rather than repeating the last reading.
    expect(got?.series).toEqual([80, null, null]);
  });

  // The regression the gauge must not reintroduce. Reading the last non-null
  // value off the window would let a mount frozen at 94 % win the cell on a
  // host whose real disks are at 20 %. The gauge avoids it by DATE instead,
  // in currentFilesystems -- so by the time a retired mount reaches here it
  // is already gone.
  it("names the live mount, not the retired one", () => {
    const both = response({
      family: "filesystem",
      key_columns: ["filesystem", "mountpoint"],
      columns: ["used", "free"],
      series: [
        {
          key: { filesystem: "ark", mountpoint: "/mnt/ark" },
          points: [[tNow, 20, 80]],
        },
      ],
    });

    const rows = buildRows(
      [
        {
          ...hostFixture,
          filesystems: [
            gauge({ label: "ark", used: 20, free: 80 }),
            // Frozen a day before the host last spoke: retired.
            gauge({
              label: "old",
              ts: "2026-08-09T02:00:00Z",
              used: 94,
              free: 6,
            }),
          ],
        },
      ],
      new Map([[1, trendsWith(both)]]),
    );

    expect(rows[0]!.fullest?.mount).toBe("/mnt/ark");
    expect(rows[0]!.fullest?.pct).toBe(20);
  });

  // A hub that does not send the gauge yet falls back to the window, exactly
  // as before -- including the last-slot rule, which is what kept a retired
  // series from winning back when no date was available.
  it("falls back to the window when the host carries no gauge", () => {
    const rows = buildRows(
      [hostFixture],
      new Map([
        [
          1,
          trendsWith(
            response({
              family: "filesystem",
              key_columns: ["filesystem"],
              columns: ["used", "free"],
              series: [
                { key: { filesystem: "root" }, points: [[tNow, 60, 40]] },
              ],
            }),
          ),
        ],
      ]),
    );

    expect(rows[0]!.fullest?.mount).toBe("root");
    expect(rows[0]!.fullest?.pct).toBe(60);
    expect(rows[0]!.fullest?.asOf).toBeNull();
  });
});
