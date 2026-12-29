import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ConditionKindInfo, ConditionRow, Host } from "../../lib/api";
import { catalogueOf } from "./conditions";
import { ABSENT } from "../../lib/format";
import type { HostRow } from "./hostColumns";
import type { ContainerRow } from "./FleetContainers";
import { FleetPage, buildHostRows, fleetTitle, freshness } from "./FleetPage";

const NOW = new Date("2026-08-10T14:00:00Z");

function makeRow(overrides: Partial<HostRow> = {}): HostRow {
  return {
    id: 1,
    hostname: "web-01",
    window: null,
    last_seen: "2026-08-10T13:59:30Z",
    cpu_total: 42,
    mem_used: 4_000_000_000,
    mem_total: 16_000_000_000,
    uptime_s: 864_000,
    threads: null,
    cpu: [{ name: "user", color: "var(--s1)", values: [10, 12] }],
    reporting: [10, 12],
    mem: [{ name: "used", color: "var(--s1)", values: [3e9, 4e9] }],
    rx: [1e6, 2e6],
    tx: [5e5, 6e5],
    rxPeak: [],
    txPeak: [],
    // The gauges the traffic cell and the fleet tile actually read. The
    // series above are the sparkline, which still follows the range; these
    // do not, which is the whole point of them being separate.
    net_rx_bytes: 1.5e6,
    net_tx_bytes: 5.5e5,
    fullest: { mount: "/", pct: 41 },
    disk: [],
    ...overrides,
  };
}

function makeContainer(overrides: Partial<ContainerRow> = {}): ContainerRow {
  return {
    id: 1,
    container_key: "9f2c1ab3",
    name: "postgres",
    image: "postgres:16",
    is_agent: false,
    docker_state: null,
    health: null,
    state_since: null,
    started_at: null,
    restarts_window: 0,
    recreates_window: 0,
    last_restart: null,
    restarts_window_seconds: 86400,
    restart_count: null,
    labels: null,
    last_seen: "2026-08-10T14:00:00Z",
    host_id: 1,
    hostname: "web-01",
    ...overrides,
  };
}

/** A rail figure by the href it leads to -- its accessible name is the whole
 * figure ("22 containers"), which is not worth matching on. */
function tile(href: string): HTMLElement {
  return document.querySelector<HTMLElement>(`.srail a[href="${href}"]`)!;
}

/** The line under the hosts page's title. */
function headLine(): string {
  return document.querySelector(".fleetline")?.textContent ?? "";
}

function renderPage(props: Parameters<typeof FleetPage>[0] = {}) {
  return render(
    <FleetPage
      now={NOW}
      rows={[makeRow()]}
      containers={[makeContainer()]}
      {...props}
    />,
  );
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// The conditions the hub would serve, and its kind catalogue. This page used
// to derive both from the rows it happened to have, which is why nothing on it
// could say when a condition began.
const KINDS: ConditionKindInfo[] = [
  { kind: "silent", label: "Stopped reporting", severity: "critical" },
  { kind: "sporadic", label: "Reporting sporadically", severity: "warning" },
  { kind: "failed-units", label: "Failed units", severity: "warning" },
  {
    kind: "disk",
    label: "Filesystem nearly full",
    severity: "warning",
    thresholds: {
      warn_pct: 90,
      crit_pct: 95,
      warn_free: 100 * 1024 ** 3,
      crit_free: 20 * 1024 ** 3,
    },
  },
  { kind: "drive", label: "Drive errors", severity: "critical" },
];
const CATALOGUE = catalogueOf(KINDS);

let conditionId = 0;
function cond(
  hostId: number,
  hostname: string,
  over: Partial<ConditionRow> = {},
): ConditionRow {
  return {
    id: ++conditionId,
    host_id: hostId,
    hostname,
    kind: "failed-units",
    subject: "",
    severity: "warning",
    opened_ts: "2026-08-10T09:00:00Z",
    opened_at_least: false,
    detail: { count: 3 },
    measured_ts: null,
    stale: false,
    ...over,
  };
}

/** A critical disk: high enough AND with little enough left, which is the
 * compound rule the hub judges by. */
function fullDisk(hostId: number, hostname: string): ConditionRow {
  return cond(hostId, hostname, {
    kind: "disk",
    subject: "root",
    severity: "critical",
    detail: { pct: 97, mount: "/", free: 3e9 },
  });
}

describe("FleetPage entity tabs", () => {
  it("swaps the list and the filter's placeholder when the entity changes", () => {
    const hosts = renderPage();

    // Hosts open as the table.
    expect(screen.getByRole("link", { name: "web-01" })).toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/filter hosts/i)).toBeInTheDocument();

    hosts.unmount();
    renderPage({ entity: "containers" });

    expect(
      screen.getByPlaceholderText(/filter containers/i),
    ).toBeInTheDocument();
    // A stack with nothing wrong at the page's clock arrives folded.
    expect(
      screen.getByRole("rowheader", { name: /on web-01/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "postgres" })).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Uptime" })).toBeNull();
  });

  // The host is named ONCE, by the group it heads. A Host column beside it
  // restated that heading on every row -- eighty-four rows saying what four
  // headings say, in the widest table on the page.
  it("names the container list it is showing", () => {
    renderPage({ entity: "containers" });
    expect(
      screen.getByRole("heading", { level: 1, name: "Containers" }),
    ).toBeInTheDocument();
  });

  // The hosts page opens with its answer: how many hosts need someone.
  it("opens with how many hosts need attention", () => {
    renderPage({
      rows: [makeRow({ id: 1 }), makeRow({ id: 2, hostname: "db-01" })],
      conditionRows: [cond(2, "db-01")],
      catalogue: CATALOGUE,
    });

    expect(
      screen.getByRole("heading", {
        level: 1,
        name: "1 host needs attention",
      }),
    ).toBeInTheDocument();
  });

  it("counts the hosts that need attention, never the fleet", () => {
    expect(fleetTitle(2)).toBe("2 hosts need attention");
    expect(fleetTitle(1)).toBe("1 host needs attention");
    expect(fleetTitle(0)).toBeNull();
  });

  it("counts a host that is off for its open conditions only", () => {
    const off = makeRow({
      id: 2,
      hostname: "nas",
      last_seen: "2020-01-01T00:00:00Z",
      received_at: null,
      intermittent: true,
    });
    const { unmount } = renderPage({
      rows: [makeRow({ id: 1 }), off],
      conditionRows: [],
      catalogue: CATALOGUE,
    });
    expect(screen.getByRole("img", { name: "off" })).toBeInTheDocument();
    expect(screen.queryByText(/needs? attention/i)).toBeNull();
    unmount();

    renderPage({
      rows: [makeRow({ id: 1 }), off],
      conditionRows: [cond(2, "nas")],
      catalogue: CATALOGUE,
    });
    expect(
      screen.getByRole("heading", {
        level: 1,
        name: "1 host needs attention",
      }),
    ).toBeInTheDocument();
  });

  // No line about a healthy fleet; the page's name stays for screen readers.
  it("shows no headline when nothing needs attention", () => {
    renderPage({
      rows: [makeRow({ id: 1 })],
      conditionRows: [],
      catalogue: CATALOGUE,
    });

    expect(screen.getByRole("heading", { level: 1 })).toHaveClass("sr-only");
    expect(screen.queryByText(/healthy|needs? attention/i)).toBeNull();
  });

  it("names the host in the group header and not again on every row", () => {
    renderPage({ entity: "containers" });

    expect(screen.queryByRole("columnheader", { name: "Host" })).toBeNull();
    // Once for the one container: the group heading, and nothing else.
    expect(screen.getAllByRole("link", { name: "web-01" })).toHaveLength(1);
  });

  // The counts line reads whichever entity is on screen. Host conditions and
  // container states are different vocabularies over different rows, and one
  // line showing both would be counting two things in one row of chips.
  describe("the container counts line", () => {
    // Five minutes behind a host that is still posting: silent, and inside
    // the window where gone would offer to purge it.
    const SILENT = makeContainer({
      id: 2,
      container_key: "shop/web",
      name: "web",
      last_seen: "2026-08-10T13:55:00Z",
      host_last_seen: "2026-08-10T14:00:00Z",
    });
    // Two hours behind the same host: gone, and counted there rather than
    // twice. It used to be both -- the Silent chip counted every row whose
    // own name cell carried a "gone" pill.
    const GONE = makeContainer({
      id: 3,
      container_key: "shop/api",
      name: "api",
      last_seen: "2026-08-10T12:00:00Z",
      host_last_seen: "2026-08-10T14:00:00Z",
    });

    it("counts container states, not host conditions", () => {
      renderPage({
        entity: "containers",
        containers: [
          makeContainer({ host_last_seen: "2026-08-10T14:00:00Z" }),
          SILENT,
          GONE,
        ],
      });

      const list = screen.getByRole("list", { name: /by kind/i });
      expect(
        within(list).getByRole("link", { name: "silent, 1, Warning" }),
      ).toBeInTheDocument();
      expect(
        within(list).getByRole("link", { name: "gone, 1, Warning" }),
      ).toBeInTheDocument();
      // The one that is fine is not a chip: a filter names what is wrong.
      expect(within(list).queryByText("reporting")).toBeNull();
    });

    it("narrows the list to the state that was picked", () => {
      renderPage({
        entity: "containers",
        attention: "silent",
        onAttentionChange: vi.fn(),
        containers: [
          makeContainer({ host_last_seen: "2026-08-10T14:00:00Z" }),
          SILENT,
        ],
      });

      // Scoped to the LIST. The attention band above it names the same
      // containers -- that is what a band is -- so an unscoped query now finds
      // the sentence as well as the row.
      const list = within(screen.getByRole("table"));
      expect(list.getByRole("link", { name: "web" })).toBeInTheDocument();
      expect(list.queryByRole("link", { name: "postgres" })).toBeNull();
    });

    it("narrows to the gone containers on their own", () => {
      renderPage({
        entity: "containers",
        attention: "gone",
        onAttentionChange: vi.fn(),
        containers: [SILENT, GONE],
      });

      const list = within(screen.getByRole("table"));
      expect(list.getByRole("link", { name: "api" })).toBeInTheDocument();
      expect(list.queryByRole("link", { name: "web" })).toBeNull();
    });

    // The counts line drops a kind once nothing carries it, so a link to a
    // filter whose last container recovered would leave an empty list, no
    // chip, and no way out short of editing the URL.
    it("offers a way out of a filter nothing matches any more", () => {
      renderPage({
        entity: "containers",
        attention: "silent",
        onAttentionChange: vi.fn(),
        containers: [makeContainer({ host_last_seen: "2026-08-10T14:00:00Z" })],
      });

      expect(screen.queryByRole("list", { name: /by kind/i })).toBeNull();
      expect(
        screen.getByRole("link", { name: /show all/i }),
      ).toBeInTheDocument();
    });

    // A host kind in the URL while the container list is up would otherwise
    // narrow it to nothing and read as a broken page.
    it("ignores a host kind on the container tab", () => {
      renderPage({
        entity: "containers",
        attention: "failed-units",
        onAttentionChange: vi.fn(),
        // Both silent, so both stacks arrive open.
        containers: [
          makeContainer({
            last_seen: SILENT.last_seen,
            host_last_seen: SILENT.host_last_seen,
          }),
          SILENT,
        ],
      });

      const list = within(screen.getByRole("table"));
      expect(list.getByRole("link", { name: "postgres" })).toBeInTheDocument();
      expect(list.getByRole("link", { name: "web" })).toBeInTheDocument();
    });
  });
});

describe("FleetPage toolbar", () => {
  // One switch between the two views of the same cells, and still no range
  // picker: the window is fixed (FLEET_RANGE).
  it("switches between the table and cards, and remembers the choice", async () => {
    const user = userEvent.setup();
    const first = renderPage();

    expect(screen.getByRole("button", { name: "Table" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("table")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Cards" }));
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByRole("article", { name: "web-01" })).toBeInTheDocument();
    expect(window.localStorage.getItem("netra.fleet.view")).toBe("cards");

    // A fresh page in the same browser opens on the cards.
    first.unmount();
    renderPage();
    expect(screen.getByRole("article", { name: "web-01" })).toBeInTheDocument();
  });

  // A card grid has no headers to click, so its order is a control. It is
  // the table's own sortValue under each option.
  it("orders the cards by the picked reading, and only offers it for cards", async () => {
    const user = userEvent.setup();
    renderPage({
      rows: [
        makeRow({ id: 1, hostname: "web-01", reporting: [10, 20] }),
        makeRow({ id: 2, hostname: "db-01", reporting: [10, 90] }),
      ],
    });

    // Sorting is a cards-only control: the table sorts by its columns.
    expect(screen.queryByLabelText("Sort hosts")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Cards" }));

    const names = () =>
      screen.getAllByRole("article").map((a) => a.getAttribute("aria-label"));
    await user.selectOptions(screen.getByLabelText("Sort hosts"), "name");
    expect(names()).toEqual(["db-01", "web-01"]);

    await user.click(screen.getByRole("button", { name: "Table" }));
    expect(screen.queryByLabelText("Sort hosts")).toBeNull();
  });

  it("filters the list by what the tab is showing", async () => {
    const user = userEvent.setup();
    renderPage({
      rows: [makeRow(), makeRow({ id: 2, hostname: "db-01" })],
    });

    await user.type(screen.getByPlaceholderText(/filter hosts/i), "db");

    expect(screen.getByText("db-01")).toBeInTheDocument();
    expect(screen.queryByText("web-01")).toBeNull();
  });
});

describe("FleetPage, an open host", () => {
  const rows = [makeRow(), makeRow({ id: 2, hostname: "db-01" })];
  const cpu = (host: string) =>
    screen.getByRole("button", { name: `Readings for ${host}: CPU` });
  const lanes = () => screen.queryByRole("region", { name: "Readings" });

  it("stays open across Table and Cards", async () => {
    const user = userEvent.setup();
    renderPage({ rows });
    await user.click(cpu("web-01"));
    expect(lanes()).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Cards" }));
    expect(screen.getByRole("article", { name: "web-01" })).toContainElement(
      lanes(),
    );

    await user.click(screen.getByRole("button", { name: "Table" }));
    expect(cpu("web-01")).toHaveAttribute("aria-expanded", "true");
    expect(lanes()).toBeInTheDocument();
  });

  it("comes back closed after a filter took it off the list", async () => {
    const user = userEvent.setup();
    renderPage({ rows });
    await user.click(cpu("web-01"));

    // Still listed: a filter that keeps the host keeps it open.
    const filter = screen.getByPlaceholderText(/filter hosts/i);
    await user.type(filter, "web");
    expect(lanes()).toBeInTheDocument();

    await user.clear(filter);
    await user.type(filter, "db");
    expect(lanes()).toBeNull();
    await user.clear(filter);
    expect(cpu("web-01")).toHaveAttribute("aria-expanded", "false");
    expect(lanes()).toBeNull();
  });

  it("comes back closed after a poll without it", async () => {
    const user = userEvent.setup();
    const page = (shown: HostRow[]) => (
      <FleetPage now={NOW} rows={shown} containers={[]} />
    );
    const { rerender } = render(page(rows));
    await user.click(cpu("web-01"));
    rerender(page([...rows]));
    expect(lanes()).toBeInTheDocument();

    rerender(page([rows[1]!]));
    rerender(page(rows));
    expect(cpu("web-01")).toHaveAttribute("aria-expanded", "false");
    expect(lanes()).toBeNull();
  });
});

describe("FleetPage header", () => {
  // The all-clear is the ABSENCE of the row, and nothing else. A line that
  // only ever reads "nothing needs attention" is a line people stop reading,
  // and it costs the page's best position on every healthy fleet -- the same
  // reason the band it replaced was never a green card. What confirms the
  // check ran is the rail's "since last check" figure, which is on the page
  // in both states.
  it("shows no attention row at all when nothing is wrong", () => {
    renderPage();

    expect(screen.queryByRole("list", { name: /by kind/i })).toBeNull();
  });

  // Over a single host in trouble there is nothing to filter: its findings
  // are printed right under it.
  it("draws no chips while only one host is in trouble", () => {
    renderPage({
      conditionRows: [cond(1, "web-01"), fullDisk(1, "web-01")],
      catalogue: CATALOGUE,
    });

    expect(screen.queryByRole("list", { name: /by kind/i })).toBeNull();
    expect(screen.getByText("3 failed units")).toBeInTheDocument();
  });

  it("counts what is wrong by kind", () => {
    renderPage({
      rows: [makeRow(), makeRow({ id: 2, hostname: "nas-01" })],
      conditions: [
        {
          hostId: "2",
          hostname: "nas-01",
          kind: "drive",
          severity: "critical",
          label: "Drive errors",
          what: "sda has 2 pending sectors",
          since: null,
          evidence: null,
          tab: "storage",
        },
        {
          hostId: "1",
          hostname: "web-01",
          kind: "disk",
          severity: "critical",
          label: "Filesystem nearly full",
          what: "disk 99% full",
          since: "2026-08-10T13:00:00Z",
          evidence: { type: "meter", pct: 99 },
          tab: "storage",
        },
      ],
    });

    const counts = screen.getByRole("list", { name: /by kind/i });
    expect(
      within(counts).getByRole("link", { name: /Filesystem nearly full, 1/ }),
    ).toBeInTheDocument();
    expect(
      within(counts).getByRole("link", { name: /Drive errors, 1/ }),
    ).toBeInTheDocument();
  });

  it("counts only hosts that have actually reported recently", () => {
    renderPage({
      rows: [
        makeRow(),
        makeRow({ id: 2, hostname: "db-01", last_seen: null }),
        makeRow({
          id: 3,
          hostname: "old-01",
          last_seen: "2026-08-10T13:00:00Z",
        }),
      ],
    });

    expect(headLine()).toContain("1 of 3 are reporting, within the last 30 s.");
  });

  // The oldest report, not the newest: "within" has to hold for all of them.
  it("says how fresh the fleet is by its oldest report", () => {
    const rows = [
      makeRow({ last_seen: "2026-08-10T13:59:55Z" }),
      makeRow({ id: 2, last_seen: "2026-08-10T13:59:20Z" }),
    ];
    expect(freshness(rows, NOW)).toBe("All 2 reported within the last 40 s.");
    expect(freshness(rows.slice(1), NOW)).toBe(
      "It reported within the last 40 s.",
    );
    expect(freshness([makeRow({ last_seen: null })], NOW)).toBe(
      "No host is reporting.",
    );
  });

  // The containers page keeps the figure rail.
  it("says host, not hosts, for a fleet of one", () => {
    renderPage({ rows: [makeRow()], entity: "containers" });

    expect(screen.getByText(/of 1 host reporting/)).toBeInTheDocument();
  });

  // Absent is not zero: a host that has reported no rate has an unknown
  // throughput, not a throughput of nothing.
  it("leaves unknown fleet traffic out, never prints it as zero", () => {
    renderPage({
      rows: [makeRow({ net_rx_bytes: null, net_tx_bytes: null })],
    });

    expect(headLine()).toMatch(/1 container\.$/);
  });

  // rx_bytes/tx_bytes are BYTES per second, so bitrate() labelled this figure
  // "Mb/s" above rows reading "MB/s" -- off by eight and entirely plausible.
  // The third copy of that bug: #51 fixed the fleet row's traffic cell and the
  // host overview's card, and missed the figure sitting above both.
  it("states fleet traffic in bytes per second, like every row under it", () => {
    renderPage({
      rows: [makeRow({ net_rx_bytes: 1_000_000, net_tx_bytes: 1_000_000 })],
    });

    expect(headLine()).toContain("1 container, 2 MB/s in and out.");
  });

  // The reported bug. This number is a RATE, and it used to be read off the
  // end of the fetched series -- so it changed with the range, because the
  // range picks the step and the step picks the storage tier: the raw
  // instantaneous rate at 1h, a five-minute average from a quarter of an hour
  // ago at 6h and 24h. The series here disagree with the gauges precisely so
  // that reading the wrong one fails.
  it("reads the gauge rather than the end of the sparkline series", () => {
    renderPage({
      rows: [
        makeRow({
          net_rx_bytes: 1_000_000,
          net_tx_bytes: 1_000_000,
          rx: [9_000_000],
          tx: [9_000_000],
        }),
      ],
    });

    expect(headLine()).toContain(", 2 MB/s in and out.");
  });

  // A gauge has no grid and no trailing bucket, so a host whose last scrape
  // landed mid-bucket cannot silently drop out of the total. Off the series
  // it did: the trailing-null check skipped it until its next post, and the
  // tile jittered between polls at a fixed range.
  it("counts a host whose series has a trailing gap", () => {
    renderPage({
      rows: [
        makeRow({
          net_rx_bytes: 1_000_000,
          net_tx_bytes: 1_000_000,
          rx: [1_000_000, null],
          tx: [1_000_000, null],
        }),
      ],
    });

    expect(headLine()).toContain(", 2 MB/s in and out.");
  });

  // The gauge does not go absent when an agent dies -- host_current keeps
  // the last pair it was written, and the upsert coalesces so a post with no
  // net samples cannot clear it. So a host that is not reporting is skipped
  // here, the same way the trailing-null check used to skip it: otherwise a
  // machine powered off a week ago keeps counting towards a tile that says
  // "right now", and the "Hosts reporting" tile directly above contradicts
  // it on the same screen.
  it("leaves a host that stopped reporting out of the fleet total", () => {
    renderPage({
      rows: [
        makeRow({ net_rx_bytes: 1_000_000, net_tx_bytes: 1_000_000 }),
        makeRow({
          id: 2,
          hostname: "old-01",
          last_seen: "2026-08-10T13:00:00Z",
          net_rx_bytes: 9_000_000,
          net_tx_bytes: 9_000_000,
        }),
      ],
    });

    expect(headLine()).toContain(", 2 MB/s in and out.");
  });

  // And a fleet where every host has gone quiet has an UNKNOWN throughput,
  // not one of zero: skipping the last host must reach the absent marker
  // rather than falling through to "0 b/s", which reads as a fleet that is
  // up and idle.
  it("states no traffic for an entirely offline fleet, never zero", () => {
    renderPage({
      rows: [
        makeRow({
          last_seen: "2026-08-10T13:00:00Z",
          net_rx_bytes: 9_000_000,
          net_tx_bytes: 9_000_000,
        }),
      ],
    });

    expect(headLine()).toBe("No host is reporting. 1 container.");
  });
});

describe("buildHostRows", () => {
  const hosts: Host[] = [
    {
      id: 1,
      hostname: "web-01",
      last_seen: "2026-08-10T13:59:30Z",
      cpu_total: 42,
      mem_used: 4e9,
      mem_total: 16e9,
      uptime_s: 100,
      net_rx_bytes: 1.5e6,
      net_tx_bytes: 5.5e5,
      threads: null,
      location: "Roubaix, France",
      provider: "OVH",
    },
    {
      id: 2,
      hostname: "db-01",
      last_seen: null,
      cpu_total: null,
      mem_used: null,
      mem_total: null,
      uptime_s: null,
      net_rx_bytes: null,
      net_tx_bytes: null,
      threads: null,
    },
  ];
  // Where a host is arrives ON the host, reported by its own agent, so there
  // is nothing to join. This used to fetch the sites table whole and resolve
  // a name per row by id, and then the providers table on top of it.
  it("carries the location the host reported, with nothing to join", () => {
    const rows = buildHostRows(hosts);

    expect(rows[0]!.location).toBe("Roubaix, France");
    expect(rows[0]!.provider).toBe("OVH");
    expect(rows[1]!.location).toBeUndefined();
  });

  it("leaves every unfetched series empty rather than inventing a zero", () => {
    const rows = buildHostRows(hosts);

    expect(rows[0]!.cpu).toEqual([]);
    expect(rows[0]!.rx).toEqual([]);
    // null, not a zero percentage: nothing measured this host's disks, and
    // an empty green meter would say they are empty.
    expect(rows[0]!.fullest).toBeNull();
  });
});

describe("FleetPage data fetching", () => {
  // The location arrives with the host list. It used to take a second
  // whole-table read of /sites to resolve a name by id, and then a third of
  // /providers on top of that -- all to answer a question every agent had
  // been answering on every metadata post.
  it("draws the location from the host list alone, asking for nothing else", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes("/containers")
        ? []
        : [
            {
              id: 1,
              hostname: "web-01",
              last_seen: "2026-08-10T13:59:30Z",
              cpu_total: 1,
              mem_used: null,
              mem_total: null,
              uptime_s: 10,
              threads: null,
              location: "Roubaix, France",
              provider: "OVH",
            },
          ];
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<FleetPage now={NOW} />);

    await waitFor(() => expect(screen.getByText("web-01")).toBeInTheDocument());
    expect(screen.getByText("OVH \u00b7 Roubaix, France")).toBeInTheDocument();

    const urls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(urls.filter((u) => u.endsWith("/api/v1/sites"))).toHaveLength(0);
    expect(urls.filter((u) => u.endsWith("/api/v1/providers"))).toHaveLength(0);
    // And still never one detail call per host, which is what the site join
    // was avoiding in the first place.
    expect(urls.filter((u) => /\/api\/v1\/hosts\/\d+$/.test(u))).toHaveLength(
      0,
    );
  });

  // A fleet that goes green because nobody looked is the exact failure the
  // condition engine exists to prevent: with no answer from the hub, every row
  // below carries no mark, and nothing on the page would say why.
  it("says so when the hub could not be asked what is wrong", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/conditions"))
          return new Response("", { status: 500 });
        if (url.includes("/containers"))
          return new Response(JSON.stringify({ hosts: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        return new Response(
          JSON.stringify(
            url.includes("/sites")
              ? []
              : [
                  {
                    id: 1,
                    hostname: "web-01",
                    last_seen: "2026-08-10T13:59:30Z",
                    cpu_total: 1,
                    mem_used: null,
                    mem_total: null,
                    uptime_s: 10,
                    threads: null,
                  },
                ],
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    render(<FleetPage now={NOW} />);

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        /could not be asked what is wrong/i,
      ),
    );
    // And the host list it did get still renders -- one failing listing must
    // not claim the rest of the page is gone.
    expect(screen.getByText("web-01")).toBeInTheDocument();
  });

  // Containers are a per-host fan-out with no fleet-wide endpoint; one
  // failing call must not claim the host list that already rendered is gone.
  it("keeps the host list when only the container fan-out fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/containers"))
          return new Response("", { status: 500 });
        // The conditions call answers, so the alert below is unambiguously
        // the containers one: this test is about a failing listing not
        // claiming the host list failed, and two broken calls would prove
        // less.
        if (url.includes("/conditions"))
          return new Response(JSON.stringify({ conditions: [], kinds: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        return new Response(
          JSON.stringify(
            url.includes("/sites")
              ? []
              : [
                  {
                    id: 1,
                    hostname: "web-01",
                    last_seen: "2026-08-10T13:59:30Z",
                    cpu_total: 1,
                    mem_used: null,
                    mem_total: null,
                    uptime_s: 10,
                    threads: null,
                  },
                ],
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    render(<FleetPage now={NOW} />);

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        /containers did not/i,
      ),
    );
    expect(screen.getByText("web-01")).toBeInTheDocument();
  });

  it("says what went wrong instead of rendering an empty fleet", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 500 })),
    );

    render(<FleetPage now={NOW} />);

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
  });

  // The band existed from the start and had nothing to render: `conditions`
  // defaulted to [], so this page said "nothing needs attention" beside a
  // host whose own page was showing three failed units in red.
  it("derives what is wrong from the rows instead of claiming nothing is", () => {
    render(
      <FleetPage
        rows={[
          makeRow({ id: 1, hostname: "web-01" }),
          makeRow({ id: 2, hostname: "db-01" }),
        ]}
        conditionRows={[cond(2, "db-01")]}
        catalogue={CATALOGUE}
        now={NOW}
      />,
    );

    expect(screen.getByText("3 failed units")).toBeInTheDocument();
    expect(
      screen.getByRole("columnheader", { name: /needs attention/i }),
    ).toBeInTheDocument();
  });

  // The point of the counts line, in one assertion: the number of entries is
  // bounded by how many KINDS of thing can be wrong, never by how many hosts
  // are wrong. Twelve hosts with the same problem is one line -- which is
  // what the band could not do, and why fifty warnings buried it.
  it("stays one line per kind however many hosts carry it", () => {
    render(
      <FleetPage
        rows={Array.from({ length: 12 }, (_, i) =>
          makeRow({ id: i + 1, hostname: `web-${i + 1}` }),
        )}
        conditionRows={[
          ...Array.from({ length: 12 }, (_, i) =>
            cond(i + 1, `web-${i + 1}`, { detail: { count: 1 } }),
          ),
          fullDisk(1, "web-1"),
        ]}
        catalogue={CATALOGUE}
        now={NOW}
      />,
    );

    const counts = screen.getByRole("list", { name: /by kind/i });
    expect(within(counts).getAllByRole("listitem")).toHaveLength(2);
    expect(within(counts).getByText("12")).toBeInTheDocument();
  });

  // Clicking a kind is the whole navigation model: the hosts carrying it, and
  // nothing else -- in the same columns the unfiltered list uses.
  it("filters the list to the hosts carrying the kind that was clicked", async () => {
    const user = userEvent.setup();
    render(
      <FleetPage
        rows={[
          makeRow({ id: 1, hostname: "web-01" }),
          makeRow({ id: 2, hostname: "db-01" }),
          makeRow({ id: 3, hostname: "nas-01" }),
        ]}
        conditionRows={[cond(2, "db-01"), fullDisk(3, "nas-01")]}
        catalogue={CATALOGUE}
        now={NOW}
      />,
    );

    const counts = screen.getByRole("list", { name: /by kind/i });
    await user.click(
      within(counts).getByRole("link", { name: /Failed units/ }),
    );

    expect(screen.getByText("db-01")).toBeInTheDocument();
    // The healthy host is gone, and the page says so rather than leaving the
    // reader to notice -- the band's own overflow line ("+30 more hosts") was
    // the counter-example, with nothing to click.
    expect(screen.queryByText("web-01")).toBeNull();
    expect(screen.getByRole("link", { name: /show all/i })).toBeInTheDocument();
  });

  // The chips are the filter, in the toolbar row beside the view switch and
  // the text field. There is no All / Critical / Warning segment repeating
  // their counts; a severity cut is still a link (?attn=warning).
  it("filters by the chips in the toolbar", async () => {
    const user = userEvent.setup();
    render(
      <FleetPage
        rows={[
          makeRow({ id: 1, hostname: "web-01" }),
          makeRow({ id: 2, hostname: "db-01" }),
          makeRow({ id: 3, hostname: "build-01" }),
        ]}
        conditionRows={[
          fullDisk(2, "db-01"),
          cond(3, "build-01", { detail: { count: 2 } }),
        ]}
        catalogue={CATALOGUE}
        now={NOW}
      />,
    );

    const chips = screen.getByRole("list", { name: "What is wrong, by kind" });
    expect(chips.closest(".toolbar")).not.toBeNull();

    await user.click(within(chips).getByRole("link", { name: /Failed units/ }));
    expect(screen.getByRole("link", { name: "build-01" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "db-01" })).toBeNull();
  });

  it("still filters by severity when a link asks for it", () => {
    render(
      <FleetPage
        rows={[
          makeRow({ id: 1, hostname: "web-01" }),
          makeRow({ id: 2, hostname: "db-01" }),
          makeRow({ id: 3, hostname: "build-01" }),
        ]}
        conditionRows={[
          fullDisk(2, "db-01"),
          cond(3, "build-01", { detail: { count: 2 } }),
        ]}
        attention="warning"
        onAttentionChange={() => {}}
        catalogue={CATALOGUE}
        now={NOW}
      />,
    );

    expect(screen.getByRole("link", { name: "build-01" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "db-01" })).toBeNull();
    expect(screen.getByText(/with something warning/i)).toBeInTheDocument();
  });

  // Onboarding copy in front of a hundred hosts is the page contradicting
  // itself. Reachable by opening a shared "/?attn=failed-units" link after that kind
  // cleared -- and by the text filter, which could always do it.
  it("says the filter is hiding the fleet, not that the fleet is empty", () => {
    render(
      <FleetPage
        rows={[makeRow({ id: 1, hostname: "web-01" })]}
        attention="failed-units"
        onAttentionChange={() => {}}
        catalogue={CATALOGUE}
        conditions={[]}
        now={NOW}
      />,
    );

    expect(screen.getByText(/no hosts match/i)).toBeInTheDocument();
    expect(screen.queryByText(/no hosts yet/i)).toBeNull();
  });

  it("keeps the onboarding state for a hub with no hosts at all", () => {
    render(<FleetPage rows={[]} now={NOW} />);

    expect(screen.getByText(/no hosts yet/i)).toBeInTheDocument();
  });

  // The label comes from the static kind table, not from the conditions on
  // screen: the last host carrying a kind can recover between a link being
  // sent and being opened, and "Showing 0 of 1 hosts with · show all" is a
  // sentence with its noun missing.
  it("still names the kind it is filtering to after that kind clears", () => {
    render(
      <FleetPage
        rows={[makeRow({ id: 1, hostname: "web-01" })]}
        attention="failed-units"
        onAttentionChange={() => {}}
        catalogue={CATALOGUE}
        conditions={[]}
        now={NOW}
      />,
    );

    expect(screen.getByText(/with failed units/i)).toBeInTheDocument();
  });

  // A cmd-click never reaches onAttentionChange -- it follows the href -- so
  // an href naming only the filter would drop the entity the reader is on.
  it("lets the page decide where a filter link points", () => {
    render(
      <FleetPage
        rows={[makeRow({ id: 1 }), makeRow({ id: 2, hostname: "db-01" })]}
        conditionRows={[cond(1, "web-01"), fullDisk(2, "db-01")]}
        catalogue={CATALOGUE}
        attentionHref={(next) =>
          next === "all" ? "/containers" : `/containers?attn=${next}`
        }
        now={NOW}
      />,
    );

    // The chip, not the finding line under the hostname (which links to the
    // host's own tab).
    const chips = screen.getByRole("list", { name: "What is wrong, by kind" });
    expect(
      within(chips).getByRole("link", { name: /Failed units/ }),
    ).toHaveAttribute("href", "/containers?attn=failed-units");
  });

  // The counts are computed over every row, never over the visible ones: a
  // filter is someone looking for one machine, and hiding a critical host
  // because its name does not match what was typed is exactly how an overview
  // lies.
  it("keeps the counts whole while the list is filtered", async () => {
    const user = userEvent.setup();
    render(
      <FleetPage
        rows={[
          makeRow({ id: 1, hostname: "web-01" }),
          makeRow({ id: 2, hostname: "db-01" }),
          makeRow({ id: 3, hostname: "nas-01" }),
        ]}
        conditionRows={[cond(2, "db-01"), fullDisk(3, "nas-01")]}
        catalogue={CATALOGUE}
        now={NOW}
      />,
    );

    await user.type(screen.getByPlaceholderText(/filter hosts/i), "web");
    const counts = screen.getByRole("list", { name: /by kind/i });
    // db-01 is filtered out of the list; its failed units are still counted.
    expect(
      within(counts).getByRole("link", { name: /Failed units, 1/ }),
    ).toBeInTheDocument();
  });

  // The mark replaces the worst-first ordering: rows stay where the API put
  // them, and the mark says which of them to look at. It is the pill beside
  // the hostname now rather than a rail down the row's edge -- one mark, and
  // the one that says a word instead of only a hue.
  it("tints a troubled card, leads with it, and leaves a healthy one plain", () => {
    window.localStorage.setItem("netra.fleet.view", "cards");
    render(
      <FleetPage
        rows={[
          makeRow({ id: 1, hostname: "web-01" }),
          makeRow({ id: 2, hostname: "db-01" }),
        ]}
        conditionRows={[fullDisk(2, "db-01")]}
        catalogue={CATALOGUE}
        now={NOW}
      />,
    );

    const cards = screen.getAllByRole("article");
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual([
      "db-01",
      "web-01",
    ]);
    expect(cards[0]!.className).toBe("hcard critical");
    expect(cards[1]!.className).toBe("hcard");
  });

  it("marks a troubled row and leaves a healthy one unmarked", () => {
    const { container } = render(
      <FleetPage
        rows={[
          makeRow({ id: 1, hostname: "web-01" }),
          makeRow({ id: 2, hostname: "db-01" }),
        ]}
        conditionRows={[fullDisk(2, "db-01")]}
        catalogue={CATALOGUE}
        now={NOW}
      />,
    );

    // The troubled host leads, under "Needs attention"; the healthy one
    // follows under "Healthy".
    const rows = [
      ...container.querySelectorAll("tbody tr:not(.rowdetail)"),
    ].reverse();
    expect(rows[1].querySelector(".host-cell-name")?.textContent).toBe("db-01");
    // No rail on either row any more -- the mark is the whole of it, so a
    // troubled row is no longer stated twice.
    expect(rows[0].className).toBe("");
    expect(rows[1].className).toBe("");
    // The colour is never the only channel, and the mark needs no
    // screen-reader-only word to manage that: the glyph's SHAPE is the second
    // channel by eye (see SeverityMark), and its aria-label is the word.
    expect(rows[1].querySelector(".smark")?.getAttribute("class")).toContain(
      "st-crit",
    );
    expect(rows[1].querySelector(".smark")?.getAttribute("aria-label")).toBe(
      "critical",
    );
    expect(rows[0].querySelector(".smark")).toBeNull();
    expect(rows[1].querySelector(".sr-only")).toBeNull();
  });
});

describe("FleetPage stat figures as controls", () => {
  it("switches to the containers list from the count under the title", async () => {
    const user = userEvent.setup();
    renderPage();

    expect(screen.getByPlaceholderText(/filter hosts/i)).toBeInTheDocument();

    const link = screen.getByRole("link", { name: "1 container" });
    // A real link, so middle-click and bookmarking work.
    expect(link).toHaveAttribute("href", "/containers");
    await user.click(link);

    expect(
      screen.getByPlaceholderText(/filter containers/i),
    ).toBeInTheDocument();
  });

  it("returns to the hosts list from the hosts-reporting figure", async () => {
    const user = userEvent.setup();
    renderPage({ entity: "containers" });

    await user.click(tile("/"));

    expect(screen.getByPlaceholderText(/filter hosts/i)).toBeInTheDocument();
  });

  // The containers page's title counts nothing, so its figure does. Real
  // links, with the tabs' own hrefs.
  it("keeps the containers figure on the containers list", () => {
    renderPage({ entity: "containers" });

    expect(tile("/containers")).not.toBeNull();
    expect(tile("/")).not.toBeNull();
  });

  // A fan-out that has not answered knows nothing about the count, and the
  // absent marker is what says so -- 0 would be a claim.
  it("marks the containers figure absent when nobody has answered", () => {
    render(<FleetPage now={NOW} rows={[makeRow()]} entity="containers" />);

    expect(tile("/containers")).not.toBeNull();
    expect(screen.getByText(ABSENT)).toBeInTheDocument();
  });

  // Fleet traffic is a rate, not a set: there is no list of it to go to, and
  // a tile that looks clickable and does nothing is worse than an inert one.
  it("leaves the fleet traffic figure inert", () => {
    renderPage({ entity: "containers" });

    expect(screen.getByText(/in \+ out/).closest("a")).toBeNull();
  });
});

// The gap between FleetPage and FleetContainers: `rows` arrives already
// filtered, so an empty one means either "the fleet has none" or "your search
// matched none". Only the page knows which, and the capability note must not
// answer the second -- filtering a fleet down to nothing would otherwise reply
// "no cgroup scopes ... re-run setup-agent.sh", turning a search term into an
// instruction to go and reconfigure a host.
describe("FleetPage, the container filter and the capability note", () => {
  const broken = makeRow({
    id: 2,
    hostname: "web-02",
    capabilities: { containers: "no-cgroup-scopes" },
  });

  it("explains a genuinely empty container list", async () => {
    renderPage({
      entity: "containers",
      rows: [makeRow(), broken],
      containers: [],
    });

    expect(screen.getByText(/setup-agent\.sh/)).toBeInTheDocument();
  });

  // A filtered list that still has rows keeps the note: there it annotates
  // what is shown rather than standing in for it.
  it("keeps the note on a filtered list that still has rows", async () => {
    const user = userEvent.setup();
    renderPage({ entity: "containers", rows: [makeRow(), broken] });
    await user.type(screen.getByPlaceholderText(/filter containers/i), "post");

    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByText(/setup-agent\.sh/)).toBeInTheDocument();
  });

  it("does not blame a host for a search that matched nothing", async () => {
    const user = userEvent.setup();
    renderPage({ entity: "containers", rows: [makeRow(), broken] });
    await user.type(screen.getByPlaceholderText(/filter containers/i), "zzz");

    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByText(/setup-agent\.sh/)).toBeNull();
    expect(screen.queryByText("No containers collected")).toBeNull();
  });
});
