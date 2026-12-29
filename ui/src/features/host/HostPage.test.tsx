import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { StrictMode } from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { HostDetail, MetricsResponse } from "../../lib/api";
import type { Range } from "../../lib/range";
import { ABSENT } from "../../lib/format";
import { LOADING } from "./tabs/resolveSpec";

// The only file in this feature that talks to the network, so the only one
// that mocks it: the four tab components take plain props and are tested
// without any async at all.
vi.mock("../../lib/api", () => ({
  getHost: vi.fn(),
  getContainers: vi.fn(),
  getFilesystems: vi.fn(),
  getAddresses: vi.fn(),
  getPackages: vi.fn(),
  getUnits: vi.fn(),
  getMetrics: vi.fn(),
  getEvents: vi.fn(),
  getConditions: vi.fn(),
  getDrives: vi.fn(),
  getInterfaces: vi.fn(),
  getArrays: vi.fn(),
  getArraySyncs: vi.fn(),
  getMutes: vi.fn(),
}));

import * as api from "../../lib/api";
import {
  familyStep,
  HostPage,
  HOST_TABS,
  hostTabHref,
  mergeWindowed,
} from "./HostPage";

const host: HostDetail = {
  id: 7,
  hostname: "kessel",
  location: "Zurich, Switzerland",
  provider: "Init7",
  facility: "ZRH2",
  last_seen: new Date().toISOString(),
  cpu_total: 12,
  mem_used: 4_000_000_000,
  mem_total: 8_000_000_000,
  memory_installed: null,
  uptime_s: 86_400,
  net_rx_bytes: null,
  net_tx_bytes: null,
  fingerprint: "fp",
  host_type: "vps",
  agent_version: "0.4.1",
  go_version: "go1.25",
  kernel: "6.8.0-31-generic",
  os_name: "Ubuntu 24.04",
  arch: "amd64",
  cpu_model: "EPYC 7003",
  cores: 4,
  threads: 8,
  memory_total: 8_000_000_000,
  latitude: null,
  longitude: null,
  created_at: "2026-01-01T00:00:00Z",
  capabilities: { docker: "ok", smart: "not permitted" },
};

function metrics(family: string): MetricsResponse {
  return {
    family,
    tier: "raw",
    step_s: 60,
    window: { from: "2026-08-10T00:00:00Z", to: "2026-08-10T01:00:00Z" },
    requested_window: {
      from: "2026-08-10T00:00:00Z",
      to: "2026-08-10T01:00:00Z",
    },
    warnings: [],
    key_columns: [],
    columns: ["cpu_total"],
    series: [{ key: {}, points: [[1_754_784_000_000, 4]] }],
    truncated: false,
  };
}

beforeEach(() => {
  vi.mocked(api.getMutes).mockResolvedValue([]);
  vi.mocked(api.getHost).mockResolvedValue(host);
  vi.mocked(api.getMetrics).mockImplementation((_id, params) =>
    Promise.resolve(metrics(params.family)),
  );
  vi.mocked(api.getContainers).mockResolvedValue([]);
  vi.mocked(api.getFilesystems).mockResolvedValue([]);
  vi.mocked(api.getAddresses).mockResolvedValue([]);
  vi.mocked(api.getPackages).mockResolvedValue([]);
  vi.mocked(api.getUnits).mockResolvedValue([]);
  vi.mocked(api.getEvents).mockResolvedValue([]);
  vi.mocked(api.getDrives).mockResolvedValue([]);
  vi.mocked(api.getInterfaces).mockResolvedValue([]);
  vi.mocked(api.getArrays).mockResolvedValue([]);
  vi.mocked(api.getArraySyncs).mockResolvedValue([]);
  vi.mocked(api.getConditions).mockResolvedValue({ conditions: [], kinds: [] });
});

describe("hostTabHref", () => {
  it("is the URL contract Wave 5's router has to honour", () => {
    expect(hostTabHref(7, "system")).toBe("/hosts/7/system");
    expect(hostTabHref("7", "overview")).toBe("/hosts/7/overview");
  });
});

// SMART at 30d asks 6h so the hub buckets it; everything else keeps the
// range's own step.
describe("familyStep", () => {
  it("coarsens only SMART at 30d", () => {
    expect(familyStep("smart", "30d", "1h")).toBe("6h");
    expect(familyStep("smart", "7d", "1h")).toBe("1h");
    expect(familyStep("smart", "3mo", "24h")).toBe("24h");
    expect(familyStep("host", "30d", "1h")).toBe("1h");
  });
});

// The windowed families are filed by the range they were asked for, so a
// tab can never draw another range's chart while its own answer is out.
describe("mergeWindowed", () => {
  const at = (n: number) => ({ family: `f${n}` }) as unknown as MetricsResponse;

  it("files windowed families under their range and leaves inventories out", () => {
    const next = mergeWindowed({}, "7d", "system", {
      hostMetrics: at(1),
      units: [],
      netMetrics: undefined,
    });
    expect(next).toEqual({
      "7d": { families: { hostMetrics: at(1) }, tabs: ["system"] },
    });
  });

  it("never shows one range's family under another", () => {
    const next = mergeWindowed(
      mergeWindowed({}, "7d", "network", {
        hostMetrics: at(1),
        netMetrics: at(2),
      }),
      "12mo",
      "system",
      { hostMetrics: at(3) },
    );
    expect(next["12mo"]?.families).toEqual({ hostMetrics: at(3) });
    expect(next["7d"]?.families).toEqual({
      hostMetrics: at(1),
      netMetrics: at(2),
    });
  });

  it("merges a later answer of the same range, and records which tabs answered", () => {
    const next = mergeWindowed(
      mergeWindowed({}, "30d", "network", {
        hostMetrics: at(1),
        netMetrics: at(2),
      }),
      "30d",
      "system",
      { hostMetrics: at(3) },
    );
    expect(next["30d"]).toEqual({
      families: { hostMetrics: at(3), netMetrics: at(2) },
      tabs: ["network", "system"],
    });
  });

  it("keeps the range on screen and the one before it, and no more", () => {
    let cache = mergeWindowed({}, "7d", "system", { hostMetrics: at(1) });
    cache = mergeWindowed(cache, "30d", "system", { hostMetrics: at(2) });
    cache = mergeWindowed(cache, "12mo", "system", { hostMetrics: at(3) });
    expect(Object.keys(cache)).toEqual(["30d", "12mo"]);
    // Going back to 30d makes it the newest, and 12mo the one kept.
    cache = mergeWindowed(cache, "30d", "network", { netMetrics: at(4) });
    expect(Object.keys(cache)).toEqual(["12mo", "30d"]);
    expect(cache["30d"]?.families).toEqual({
      hostMetrics: at(2),
      netMetrics: at(4),
    });
  });
});

describe("HostPage range switch", () => {
  // A range the cache has not seen: the tab keeps its whole previous
  // picture, says it is loading, and swaps when the answer lands -- never
  // an empty "nothing collected", never the two ranges mixed.
  it("keeps the previous range drawn until the new one lands", async () => {
    const event = {
      id: "e:1",
      host_id: 7,
      hostname: "kessel",
      ts: "2026-08-10T00:00:00Z",
      type: "package",
      subject: "openssl",
      detail: {},
      severity: "info" as const,
    };
    vi.mocked(api.getEvents).mockResolvedValue([event]);
    const { rerender } = render(
      <HostPage
        hostId={7}
        tab="events"
        onTabChange={() => {}}
        range="7d"
        onRangeChange={() => {}}
      />,
    );
    await screen.findByRole("row", { name: /openssl/ });

    let land: (events: (typeof event)[]) => void = () => {};
    vi.mocked(api.getEvents).mockReturnValue(
      new Promise((resolve) => {
        land = resolve;
      }),
    );
    rerender(
      <HostPage
        hostId={7}
        tab="events"
        onTabChange={() => {}}
        range="30d"
        onRangeChange={() => {}}
      />,
    );
    expect(await screen.findByText("loading 30d…")).toBeInTheDocument();
    expect(screen.getByRole("row", { name: /openssl/ })).toBeInTheDocument();

    await act(async () => {
      land([{ ...event, id: "e:2", subject: "curl" }]);
    });
    await screen.findByRole("row", { name: /curl/ });
    expect(screen.queryByRole("row", { name: /openssl/ })).toBeNull();
    expect(screen.queryByText("loading 30d…")).toBeNull();
  });
});

describe("HostPage", () => {
  it("draws a tab's families when its first poll was discarded", async () => {
    // StrictMode runs the poll effect twice and drops the first run's answer.
    // That run used to mark the series fetched on the way out, so the run that
    // replaced it asked for nothing and every panel said nothing had been read.
    render(
      <StrictMode>
        <HostPage hostId={7} tab="agent" onTabChange={() => {}} />
      </StrictMode>,
    );
    await screen.findByRole("heading", { name: "kessel" });

    await waitFor(() => expect(screen.queryByText(LOADING)).toBeNull());
  });

  it("renders every tab as a link to its own URL", async () => {
    render(<HostPage hostId={7} tab="overview" onTabChange={() => {}} />);
    await screen.findByRole("heading", { name: "kessel" });

    for (const tab of HOST_TABS) {
      expect(screen.getByRole("link", { name: tab.label })).toHaveAttribute(
        "href",
        `/hosts/7/${tab.id}`,
      );
    }
  });

  it("hands the router the tab id instead of navigating itself", async () => {
    const onTabChange = vi.fn();
    render(<HostPage hostId={7} tab="overview" onTabChange={onTabChange} />);
    await screen.findByRole("heading", { name: "kessel" });

    await userEvent.click(screen.getByRole("link", { name: "System" }));
    expect(onTabChange).toHaveBeenCalledWith("system");
  });

  it("keeps one header and one range control across tabs, and the range survives the swap", async () => {
    const { rerender } = render(
      <HostPage hostId={7} tab="overview" onTabChange={() => {}} />,
    );
    await screen.findByRole("heading", { name: "kessel" });

    await userEvent.click(screen.getByRole("button", { name: "24h" }));

    rerender(<HostPage hostId={7} tab="system" onTabChange={() => {}} />);
    await screen.findByText("Resources");
    expect(screen.getByRole("heading", { name: "kessel" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "24h" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // One control, not one per panel: a subject tab draws many charts and
    // every one of them is driven by the header's range. Counted by what a
    // range control offers, so other groups (the mutes) do not matter.
    expect(screen.getAllByRole("button", { name: "24h" })).toHaveLength(1);
  });

  it("asks the hub for absolute times only", async () => {
    render(<HostPage hostId={7} tab="system" onTabChange={() => {}} />);
    await waitFor(() => expect(api.getMetrics).toHaveBeenCalled());
    for (const call of vi.mocked(api.getMetrics).mock.calls) {
      expect(call[1].from).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(call[1].to).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
  });

  // Services are the system's; the package list has nothing to do with them.
  it("puts the units on the System tab, not beside the packages", async () => {
    const { unmount } = render(
      <HostPage hostId={7} tab="system" onTabChange={() => {}} />,
    );
    expect(
      await screen.findByText("No systemd unit has failed or is restarting."),
    ).toBeInTheDocument();
    unmount();

    vi.mocked(api.getUnits).mockClear();
    render(<HostPage hostId={7} tab="packages" onTabChange={() => {}} />);
    await waitFor(() => expect(api.getPackages).toHaveBeenCalled());
    expect(api.getUnits).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Units" })).toBeNull();
  });

  it("asks the storage tab's md syncs over the page's window", async () => {
    vi.mocked(api.getArrays).mockResolvedValue([]);
    vi.mocked(api.getArraySyncs).mockResolvedValue([]);
    render(<HostPage hostId={7} tab="storage" onTabChange={() => {}} />);
    await waitFor(() => expect(api.getArraySyncs).toHaveBeenCalled());
    const [id, from, to] = vi.mocked(api.getArraySyncs).mock.calls[0]!;
    expect(id).toBe(7);
    expect(Date.parse(to) - Date.parse(from)).toBeGreaterThan(0);
  });

  it("scopes the events tab to this host", async () => {
    render(<HostPage hostId={7} tab="events" onTabChange={() => {}} />);
    await waitFor(() => expect(api.getEvents).toHaveBeenCalled());
    expect(vi.mocked(api.getEvents).mock.calls[0][0]).toMatchObject({
      host: 7,
    });
  });

  // The fleet list's Uptime column carried a "rebooted N ago" warning. When
  // that column was removed, the comment left in its place claimed the
  // warning "lives on there too, as the header's own status" -- and nothing
  // did: hostStatus() has no reboot branch and grepping "rebooted" matched
  // only the comment asserting it. This is that warning, restored where the
  // comment said it was.
  it("warns in the header about a host that rebooted minutes ago", async () => {
    vi.mocked(api.getHost).mockResolvedValue({ ...host, uptime_s: 100 });

    render(<HostPage hostId={7} tab="overview" onTabChange={() => {}} />);

    const header = await screen.findByRole("banner", { name: "Host summary" });
    expect(within(header).getByText(/rebooted .* ago/)).toBeInTheDocument();
  });

  // "rebooted", not the duration alone. Badge's dot is aria-hidden, so a
  // screen reader hearing "1 m 40 s" cannot tell this host from one up for
  // "266 d 6 h", and a deuteranope sees only a hue change -- the state would
  // ride on colour alone. A duration is not a severity.
  it("says the word rather than colouring a bare duration", async () => {
    vi.mocked(api.getHost).mockResolvedValue({ ...host, uptime_s: 100 });

    render(<HostPage hostId={7} tab="overview" onTabChange={() => {}} />);

    const badge = await screen.findByText(/rebooted/);
    expect(badge.textContent).toMatch(/rebooted 1 m 40 s ago/);
  });

  // The header names the host and says how it is doing; where the machine
  // stands is the System tab's machine strip's to state, and it does.
  it("heads the System tab with the machine's facts", async () => {
    render(<HostPage hostId={7} tab="system" onTabChange={() => {}} />);

    const strip = await screen.findByRole("region", { name: "Machine" });
    expect(within(strip).getByText("Kernel")).toBeInTheDocument();
    expect(
      strip.compareDocumentPosition(screen.getByText("Resources")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows uptime and last seen beside the status", async () => {
    render(<HostPage hostId={7} tab="overview" onTabChange={() => {}} />);

    const header = await screen.findByRole("banner", { name: "Host summary" });
    const meta = header.querySelector(".meta")!;
    expect(meta.textContent).toMatch(/^up [^·]+ · last seen [^·]+$/);
    expect(meta.textContent).not.toContain(ABSENT);
    // The rest of the header is untouched.
    expect(within(header).getByText("online")).toBeInTheDocument();
  });

  it("draws no dot before last seen when there is no uptime", async () => {
    vi.mocked(api.getHost).mockResolvedValue({ ...host, uptime_s: null });
    render(<HostPage hostId={7} tab="overview" onTabChange={() => {}} />);

    const header = await screen.findByRole("banner", { name: "Host summary" });
    expect(header.querySelector(".meta")!.textContent).toMatch(
      /^last seen [^·]+$/,
    );
  });

  // A host up for a day is the overwhelmingly common case, and a badge on
  // every header would spend the reader's first stop on a non-event. It also
  // must not displace the reporting status beside it.
  it("says nothing about a host that has been up for a day", async () => {
    render(<HostPage hostId={7} tab="overview" onTabChange={() => {}} />);

    const header = await screen.findByRole("banner", { name: "Host summary" });
    expect(within(header).queryByText(/rebooted/)).toBeNull();
    expect(within(header).getByText("online")).toBeInTheDocument();
  });

  // uptime_s is host_current's LAST REPORTED value, not a live clock: a
  // machine that booted and then died keeps that 100 in the database for
  // ever. Announcing "rebooted 1 m 40 s ago" beside an "offline" badge dates
  // a stale reading to now -- the absent-as-a-fact inversion this warning
  // exists to expose, committed by the warning itself.
  it("says nothing about a host whose last uptime was reported days ago", async () => {
    vi.mocked(api.getHost).mockResolvedValue({
      ...host,
      uptime_s: 100,
      last_seen: new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString(),
    });

    render(<HostPage hostId={7} tab="overview" onTabChange={() => {}} />);

    const header = await screen.findByRole("banner", { name: "Host summary" });
    expect(within(header).getByText("offline")).toBeInTheDocument();
    expect(within(header).queryByText(/rebooted/)).toBeNull();
  });

  it("says off, and no uptime, for a host that is not always on", async () => {
    vi.mocked(api.getHost).mockResolvedValue({
      ...host,
      intermittent: true,
      last_seen: new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString(),
    });

    render(<HostPage hostId={7} tab="overview" onTabChange={() => {}} />);

    const header = await screen.findByRole("banner", { name: "Host summary" });
    expect(within(header).getByText("off")).toHaveClass("badge", {
      exact: true,
    });
    expect(within(header).queryByText(/^up /)).toBeNull();
    expect(within(header).getByText(/last seen/)).toBeInTheDocument();
  });

  // This page fetched its record once and never again, while the badge beside
  // the hostname judges that record against the clock at every render. Left
  // open past the three-scrape threshold, the next render of any kind -- a tab
  // click is enough -- called a host that had been posting the whole time
  // offline, blanked its traffic gauges and told the Overview it had last
  // reported four minutes ago. A record judged against a live clock has to
  // move with it.
  it("keeps a host that is still posting online after the page has been open past the stale threshold", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(api.getHost).mockImplementation(() =>
        Promise.resolve({ ...host, last_seen: new Date().toISOString() }),
      );

      const { rerender } = render(
        <HostPage hostId={7} tab="overview" onTabChange={() => {}} />,
      );
      const header = await screen.findByRole("banner", {
        name: "Host summary",
      });
      expect(within(header).getByText("online")).toBeInTheDocument();

      // Five minutes, well past the 180s in lib/host.ts.
      await act(async () => {
        vi.advanceTimersByTime(5 * 60_000);
      });
      // The tab click that used to expose it: nothing re-rendered this page
      // between polls, so the frozen record only reached the badge when
      // something else made it paint.
      rerender(<HostPage hostId={7} tab="system" onTabChange={() => {}} />);
      await screen.findByText("Resources");

      expect(within(header).getByText("online")).toBeInTheDocument();
      expect(within(header).queryByText("offline")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // The other half of the same fact: the fix must not be "never say offline".
  // A host whose record stops advancing while someone watches its page is
  // exactly what the badge is for.
  it("says offline once the record it polls stops advancing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(api.getHost).mockResolvedValue({
        ...host,
        last_seen: new Date().toISOString(),
      });

      render(<HostPage hostId={7} tab="overview" onTabChange={() => {}} />);
      const header = await screen.findByRole("banner", {
        name: "Host summary",
      });
      expect(within(header).getByText("online")).toBeInTheDocument();

      await act(async () => {
        vi.advanceTimersByTime(5 * 60_000);
      });

      expect(within(header).getByText("offline")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  // The charts under the header refresh too -- a page that looks live and is
  // frozen is the bug, not just the badge -- but on the cadence their own
  // RANGE justifies. A chart cannot change faster than its own buckets, and a
  // tab asks for up to twelve families at once.
  describe("the tab's families on the tick", () => {
    // The answer carries CPU alone; the other panels say so once it is drawn.
    const answered = /not stored at the raw resolution/;

    async function refetches(range: Range, ms: number): Promise<number> {
      render(
        <HostPage
          hostId={7}
          tab="system"
          onTabChange={() => {}}
          range={range}
          onRangeChange={() => {}}
        />,
      );
      await waitFor(() => expect(api.getMetrics).toHaveBeenCalled());
      // The first answer must be on the page: until then the series still
      // count as never fetched, and the next tick rightly asks again.
      await screen.findAllByText(answered);
      const before = vi.mocked(api.getMetrics).mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(ms);
      });
      return vi.mocked(api.getMetrics).mock.calls.length - before;
    }

    beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
    afterEach(() => vi.useRealTimers());

    // 60-second buckets: the agent's own reporting interval, so every tick
    // has something new in it.
    it("refetches on the minute at 1h", async () => {
      expect(await refetches("1h", 60_000)).toBeGreaterThan(0);
    });

    // Five-minute buckets. A minute later the same picture comes back.
    it("leaves a five-minute bucket alone for a minute at 24h", async () => {
      expect(await refetches("24h", 60_000)).toBe(0);
    });

    it("refetches at 24h once its own bucket can have moved", async () => {
      expect(await refetches("24h", 5 * 60_000)).toBeGreaterThan(0);
    });

    // Hourly buckets, capped at five minutes: the argument for slowing down
    // is waste, not a licence to be an hour stale.
    it("still catches up within five minutes at 7d", async () => {
      expect(await refetches("7d", 5 * 60_000)).toBeGreaterThan(0);
    });

    // A tick that skips the series answers them as undefined, which must not
    // wipe the charts already drawn: the tab's families are merged, not
    // replaced.
    it("keeps the drawn charts through a tick that skips the series", async () => {
      render(
        <HostPage
          hostId={7}
          tab="system"
          onTabChange={() => {}}
          range="24h"
          onRangeChange={() => {}}
        />,
      );
      await waitFor(() => expect(api.getMetrics).toHaveBeenCalled());
      await screen.findAllByText(answered);
      const fetched = vi.mocked(api.getMetrics).mock.calls.length;

      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });

      // No series asked for on this tick, and every panel still has the
      // family it read the first time.
      expect(vi.mocked(api.getMetrics).mock.calls.length).toBe(fetched);
      expect(screen.queryAllByText(LOADING)).toHaveLength(0);
    });

    // The bucket argument is about SERIES. What rides along in the same poll
    // -- units, containers, filesystems, events -- has no buckets: a unit that
    // fails is as fresh as the poll that fetched it, and the header above says
    // "last seen 20 s ago" while it does. Slowing those with the range would
    // show a host clean for five minutes after it stopped being clean.
    it("keeps fetching the tab's inventory every minute at 24h", async () => {
      render(
        <HostPage
          hostId={7}
          tab="overview"
          onTabChange={() => {}}
          range="24h"
          onRangeChange={() => {}}
        />,
      );
      await waitFor(() => expect(api.getUnits).toHaveBeenCalled());
      const before = vi.mocked(api.getUnits).mock.calls.length;

      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });

      expect(vi.mocked(api.getUnits).mock.calls.length).toBeGreaterThan(before);
    });
  });

  // The Overview pays for no family it does not draw: the containers' is the
  // largest on a Docker host, and the Containers tab's.
  it("asks for the overview's own metric families only", async () => {
    render(<HostPage hostId={7} tab="overview" onTabChange={() => {}} />);
    await screen.findByRole("region", { name: "Readings" });

    await waitFor(() =>
      expect(
        vi.mocked(api.getMetrics).mock.calls.map(([, params]) => params.family),
      ).toEqual(["host", "filesystem", "net"]),
    );
  });

  // A host that never loaded gets an error page, and its retry asks for the
  // whole page again: the header's record and the tab's families both.
  it("retries both polls from the load-failure page", async () => {
    vi.mocked(api.getHost)
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValue(host);

    render(<HostPage hostId={7} tab="overview" onTabChange={() => {}} />);
    expect(
      await screen.findByText("This page could not be loaded"),
    ).toBeInTheDocument();
    expect(screen.getByText("network down")).toBeInTheDocument();
    const unitsBefore = vi.mocked(api.getUnits).mock.calls.length;

    await userEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(
      await screen.findByRole("heading", { name: "kessel" }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(vi.mocked(api.getUnits).mock.calls.length).toBeGreaterThan(
        unitsBefore,
      ),
    );
  });

  // usePoll keeps the last good record when a poll fails, which is right --
  // but silently it is a frozen page that looks live, and Refresh would
  // change nothing visible. The numbers stay and the page says so.
  it("says the readings stopped refreshing rather than replacing the page", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(api.getHost)
        .mockResolvedValueOnce(host)
        .mockRejectedValue(new Error("network down"));

      render(<HostPage hostId={7} tab="overview" onTabChange={() => {}} />);
      await screen.findByRole("heading", { name: "kessel" });

      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });

      // By text rather than by role: this page has more than one thing it can
      // alert about -- the Overview says its own piece when the conditions
      // call fails -- so the role alone does not name which one is meant.
      expect(await screen.findByText(/stopped refreshing/)).toBeInTheDocument();
      // Still the host's page, not an error page: the hostname and the
      // readings under it are what the reader was looking at.
      expect(
        screen.getByRole("heading", { name: "kessel" }),
      ).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  // Host detail was the one screen that handed its poll error nowhere, so an
  // expired session left it on data it could no longer refresh while every
  // other screen went to the login page.
  it("hands a poll failure to the screen above it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const failure = new Error("unauthorized");
      vi.mocked(api.getHost)
        .mockResolvedValueOnce(host)
        .mockRejectedValue(failure);
      const onPollError = vi.fn();

      render(
        <HostPage
          hostId={7}
          tab="overview"
          onTabChange={() => {}}
          onPollError={onPollError}
        />,
      );
      await screen.findByRole("heading", { name: "kessel" });

      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });

      expect(onPollError).toHaveBeenCalledWith(failure);
    } finally {
      vi.useRealTimers();
    }
  });

  // The badge is judged against the clock, and nothing can refresh the record
  // it judges: after three minutes a hub outage read as a host outage.
  it("does not call the host offline while its own poll fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(api.getHost)
        .mockResolvedValueOnce({
          ...host,
          last_seen: new Date().toISOString(),
        })
        .mockRejectedValue(new Error("network down"));

      render(<HostPage hostId={7} tab="overview" onTabChange={() => {}} />);
      const header = await screen.findByRole("banner", {
        name: "Host summary",
      });
      await act(async () => {
        vi.advanceTimersByTime(10 * 60_000);
      });

      expect(await screen.findByText(/stopped refreshing/)).toBeInTheDocument();
      expect(within(header).getByText("online")).toBeInTheDocument();
      expect(
        screen.getByRole("img", { name: "CPU now 12 %" }),
      ).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not call its containers' host offline either", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const seen = new Date().toISOString();
      vi.mocked(api.getHost)
        .mockResolvedValueOnce({ ...host, last_seen: seen })
        .mockRejectedValue(new Error("network down"));
      vi.mocked(api.getContainers).mockResolvedValue([
        {
          id: 1,
          container_key: "shop/web",
          name: "shop-web-1",
          image: "nginx",
          last_seen: seen,
        } as unknown as api.Container,
      ]);

      render(<HostPage hostId={7} tab="containers" onTabChange={() => {}} />);
      const stack = await screen.findByRole("rowheader", { name: /shop/ });
      await act(async () => {
        vi.advanceTimersByTime(10 * 60_000);
      });

      expect(await screen.findByText(/stopped refreshing/)).toBeInTheDocument();
      expect(stack).toBeInTheDocument();
      expect(screen.queryByText(/offline|not reporting/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("HostPage, when one family fails", () => {
  const event = {
    id: "e:1",
    host_id: 7,
    hostname: "kessel",
    ts: "2026-08-10T00:00:00Z",
    type: "package",
    subject: "openssl",
    detail: {},
    severity: "info" as const,
  };
  const pkg = (name: string) =>
    ({ id: 1, name, version: "1" }) as unknown as api.Pkg;

  function page(tab: "system" | "packages" | "events", range: Range = "1h") {
    return (
      <HostPage
        hostId={7}
        tab={tab}
        onTabChange={() => {}}
        range={range}
        onRangeChange={() => {}}
      />
    );
  }

  /** The host family's request, and every other one answering. */
  function failHostMetrics() {
    vi.mocked(api.getMetrics).mockImplementation((_id, params) =>
      params.family === "host"
        ? Promise.reject(new Error("boom"))
        : Promise.resolve(metrics(params.family)),
    );
  }

  const cpu = () => screen.queryByRole("region", { name: "CPU chart" });

  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it("keeps the drawn panel and says it stopped refreshing", async () => {
    render(page("system"));
    await screen.findAllByText(/not stored at the raw resolution/);
    expect(cpu()).toBeInTheDocument();

    failHostMetrics();
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });

    expect(
      await screen.findByText(/stopped refreshing: no answer for host metrics/),
    ).toBeInTheDocument();
    expect(cpu()).toBeInTheDocument();
    expect(screen.queryByText(LOADING)).toBeNull();
  });

  it("keeps a drawn inventory, and drops the note once it answers", async () => {
    vi.mocked(api.getPackages).mockResolvedValue([pkg("openssl")]);
    render(page("packages"));
    await screen.findByText("openssl");

    vi.mocked(api.getPackages).mockRejectedValue(new Error("boom"));
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(
      await screen.findByText(/stopped refreshing: no answer for packages/),
    ).toBeInTheDocument();
    expect(screen.getByText("openssl")).toBeInTheDocument();

    vi.mocked(api.getPackages).mockResolvedValue([pkg("curl")]);
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(await screen.findByText("curl")).toBeInTheDocument();
    expect(screen.queryByText(/stopped refreshing/)).toBeNull();
  });

  // "Not collected" and "reported no packages" are claims about the host,
  // and nobody has answered for it.
  it("never reads a failed first load as not collected", async () => {
    failHostMetrics();
    const { unmount } = render(page("system"));
    await screen.findByText(/no answer for host metrics/);
    expect(screen.getAllByText(LOADING).length).toBeGreaterThan(0);
    expect(
      screen.queryByText(/No data has been read for this family yet/),
    ).toBeNull();
    unmount();

    vi.mocked(api.getPackages).mockRejectedValue(new Error("boom"));
    render(page("packages"));
    expect(
      await screen.findByText("Packages could not be read."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Nothing collected yet")).toBeNull();
  });

  // At 24h the series skip four ticks in five. A failed one must not sit out
  // that wait, with the note gone from the first tick that skipped it.
  it("asks for a failed series again on the next tick", async () => {
    failHostMetrics();
    render(page("system", "24h"));
    await screen.findByText(/no answer for host metrics/);

    vi.mocked(api.getMetrics).mockImplementation((_id, params) =>
      Promise.resolve(metrics(params.family)),
    );
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });

    await waitFor(() => expect(screen.queryByText(LOADING)).toBeNull());
    expect(screen.queryByText(/stopped refreshing/)).toBeNull();
  });

  it("keeps the previous range drawn when the new one fails", async () => {
    vi.mocked(api.getEvents).mockResolvedValue([event]);
    const { rerender } = render(page("events", "7d"));
    await screen.findByRole("row", { name: /openssl/ });

    vi.mocked(api.getEvents).mockRejectedValue(new Error("boom"));
    rerender(page("events", "30d"));

    expect(await screen.findByText(/no answer for events/)).toBeInTheDocument();
    expect(screen.getByRole("row", { name: /openssl/ })).toBeInTheDocument();
  });
});
