import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "./App";
import * as api from "./lib/api";
import { ApiError } from "./lib/api";

vi.mock("./lib/api", async () => {
  const actual = await vi.importActual<typeof api>("./lib/api");
  return {
    ...actual,
    getHosts: vi.fn(),
    getEvents: vi.fn(),
    getHost: vi.fn(),
    getContainers: vi.fn(),
    getFleetContainers: vi.fn(),
    getMetrics: vi.fn(),
    getFilesystems: vi.fn(),
    getAddresses: vi.fn(),
    getPackages: vi.fn(),
    getUnits: vi.fn(),
    getConfig: vi.fn(),
    getMe: vi.fn(),
  };
});

const host: api.Host = {
  id: 3,
  hostname: "web-01",
  last_seen: new Date().toISOString(),
  cpu_total: 4,
  mem_used: 1,
  mem_total: 8,
  memory_installed: null,
  uptime_s: 900,
  net_rx_bytes: null,
  net_tx_bytes: null,
  threads: null,
};

function goTo(path: string) {
  window.history.replaceState(null, "", path);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getHosts).mockResolvedValue([host]);
  vi.mocked(api.getEvents).mockResolvedValue([]);
  // Every call the host page fans out to. A vi.fn() with no resolved value
  // returns undefined, and the page's orNull() then reads .then on it --
  // which surfaces as an unhandled rejection rather than a failed test.
  vi.mocked(api.getContainers).mockResolvedValue([]);
  // The fleet's own container listing, which is ONE call for every host
  // rather than one per host. Unmocked it falls through to the real fetch for
  // the reason getConfig below is mocked, and the page's catch would swallow
  // the failure -- so the overview would render containerless and no test
  // would say why.
  vi.mocked(api.getFleetContainers).mockResolvedValue(new Map());
  vi.mocked(api.getFilesystems).mockResolvedValue([]);
  vi.mocked(api.getAddresses).mockResolvedValue([]);
  vi.mocked(api.getPackages).mockResolvedValue([]);
  vi.mocked(api.getUnits).mockResolvedValue([]);
  vi.mocked(api.getMe).mockResolvedValue({ name: "jan" });
  // The host admin page's own two calls. Unmocked they fall through to the
  // real fetch, so a test that only asks which nav link is current would make
  // a network request in jsdom and settle after the test had finished.
  vi.mocked(api.getConfig).mockResolvedValue({
    hub_url: "http://hub.test",
    notify_channels: [],
    notify_timeout_s: 45,
  });
  goTo("/");
});

afterEach(() => {
  goTo("/");
});

describe("App routing", () => {
  it("renders the fleet overview at the root", async () => {
    render(<App />);

    expect(await screen.findByText("web-01")).toBeInTheDocument();
  });

  // The overview is remounted by every navigation back to it, so its first
  // render has no data. Rendering the page anyway showed "No hosts yet" and
  // a fleet of zeros until the request landed -- an answer about a fleet
  // nobody had been asked about yet.
  it("does not claim an empty fleet before the first response lands", async () => {
    let release: (value: (typeof host)[]) => void = () => {};
    vi.mocked(api.getHosts).mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    render(<App />);

    expect(screen.queryByText("No hosts yet")).not.toBeInTheDocument();
    expect(screen.getByText("Loading…")).toBeInTheDocument();

    release([host]);
    expect(await screen.findByText("web-01")).toBeInTheDocument();
  });

  // The hub serves index.html for any path that is not a file, so a deep
  // link is a real URL a reload must survive. This is the app's half of
  // that contract.
  it("renders a deep link straight from the address bar", async () => {
    vi.mocked(api.getHost).mockResolvedValue({
      ...host,
      os: null,
      kernel: null,
      arch: null,
      virtualization: null,
      agent_version: null,
      capabilities: [],
    } as unknown as api.HostDetail);
    vi.mocked(api.getMetrics).mockResolvedValue({
      family: "host",
      tier: "raw",
      step_s: 60,
      window: { from: "2026-08-10T00:00:00Z", to: "2026-08-10T01:00:00Z" },
      requested_window: {
        from: "2026-08-10T00:00:00Z",
        to: "2026-08-10T01:00:00Z",
      },
      warnings: [],
      key_columns: [],
      columns: [],
      series: [],
      truncated: false,
    });
    goTo("/hosts/3/graphs");

    render(<App />);

    expect(
      await screen.findByRole("heading", { name: "web-01" }),
    ).toBeInTheDocument();
  });

  // The containers list lived at /?entity=containers until it became a page
  // of its own. Somebody's bookmark and every link already sent still say
  // that, and silently rendering the HOST list for them is the worst answer:
  // it looks like the page they asked for, one list too far.
  it("sends the old container-list URL to the page it became", async () => {
    goTo("/?entity=containers");

    render(<App />);

    await waitFor(() => expect(window.location.pathname).toBe("/containers"));
    expect(window.location.search).toBe("");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Containers" }),
    ).toBeInTheDocument();
  });

  // The rest of the query string is not the parameter's to take with it: a
  // link filtered to a container state has to arrive filtered.
  it("keeps the other filters while it redirects", async () => {
    goTo("/?entity=containers&attn=unhealthy");

    render(<App />);

    await waitFor(() => expect(window.location.pathname).toBe("/containers"));
    expect(window.location.search).toBe("?attn=unhealthy");
  });

  it("says so rather than rendering an empty shell for an unknown path", async () => {
    goTo("/nowhere");

    render(<App />);

    expect(await screen.findByText(/no such page/i)).toBeInTheDocument();
  });

  // Every link in this app is a real anchor -- middle-click and copy-link
  // have to work -- and one delegated handler at the root routes them, so a
  // link added to any page is routed without being wired to anything.
  it("routes a plain anchor rendered by a page, without a full page load", async () => {
    render(<App />);
    const link = await screen.findByRole("link", { name: "web-01" });

    await userEvent.click(link);

    await waitFor(() =>
      expect(window.location.pathname).toBe("/hosts/3/overview"),
    );
  });

  // A 401 is the session having expired. It is a routing decision, not
  // something to render: leaving the reader on an empty overview with no
  // explanation is the failure here.
  it("sends an expired session to the login page", async () => {
    vi.mocked(api.getHosts).mockRejectedValue(
      new ApiError(401, "unauthorized"),
    );

    render(<App />);

    await waitFor(() => expect(window.location.pathname).toBe("/login"));
  });

  // The fleet draws every row over one fixed window, so it has no picker and
  // takes no range from the URL. A link carrying one is not an error: it is
  // ignored, and the page still renders the fleet.
  it("ignores a range in the URL on the fleet", async () => {
    goTo("/?range=6h");

    render(<App />);

    expect(await screen.findByText("web-01")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "6h" })).toBeNull();
    expect(screen.queryByRole("button", { name: "24h" })).toBeNull();
  });

  // A toggle is a way of looking at this page, not a different place:
  // pushing an entry per click would turn Back into an undo of fiddling.
  it("replaces rather than pushes when a range toggle changes", async () => {
    goTo("/hosts/3/graphs");
    render(<App />);
    await screen.findByRole("button", { name: "6h" });
    const before = window.history.length;

    await userEvent.click(screen.getByRole("button", { name: "1h" }));

    await waitFor(() => expect(window.location.search).toContain("range=1h"));
    expect(window.history.length).toBe(before);
  });
});

/**
 * The range used to scatter: every page fell back to its own hardcoded
 * literal -- the host page to "6h", the fleet to "24h" -- because nothing
 * ever wrote a choice back. Which range you got depended on where you were
 * rather than on what you had picked.
 */
describe("the range sticks", () => {
  function hostDetail() {
    return {
      ...host,
      os: null,
      kernel: null,
      arch: null,
      virtualization: null,
      agent_version: null,
      capabilities: [],
    } as unknown as api.HostDetail;
  }

  function noMetrics() {
    return {
      family: "host",
      tier: "raw",
      step_s: 60,
      window: { from: "2026-08-10T00:00:00Z", to: "2026-08-10T01:00:00Z" },
      requested_window: {
        from: "2026-08-10T00:00:00Z",
        to: "2026-08-10T01:00:00Z",
      },
      warnings: [],
      key_columns: [],
      columns: [],
      series: [],
      truncated: false,
    };
  }

  beforeEach(() => {
    localStorage.clear();
    vi.mocked(api.getHost).mockResolvedValue(hostDetail());
    vi.mocked(api.getMetrics).mockResolvedValue(
      noMetrics() as unknown as api.MetricsResponse,
    );
  });

  function pressed(name: string) {
    return screen.getByRole("button", { name }).getAttribute("aria-pressed");
  }

  it("carries a host page choice to the next page that offers one", async () => {
    goTo("/hosts/3/graphs");
    const hostPage = render(<App />);
    await screen.findByRole("button", { name: "1h" });

    await userEvent.click(screen.getByRole("button", { name: "1h" }));
    await waitFor(() => expect(localStorage.getItem("netra.range")).toBe("1h"));

    // Unmounted, not left on screen: a second App beside the first would put
    // two "1h" buttons in the document and the query below could not tell
    // which page it was asking about.
    hostPage.unmount();
    goTo("/hosts/3/graphs");
    render(<App />);

    // 6h is the literal this page used to hardcode -- the assertion is that
    // it no longer wins over what was actually picked.
    await waitFor(() => expect(pressed("1h")).toBe("true"));
    expect(pressed("6h")).toBe("false");
  });

  // Settings offers 12h and the host page does not. The host page has to
  // show something it can press, but the CHOICE is not overwritten --
  // coming back to a page that offers 12h shows 12h again, not the widened
  // version some other page had to display.
  it("shows an unoffered choice clamped without forgetting it", async () => {
    localStorage.setItem("netra.range", "12h");
    goTo("/hosts/3/graphs");

    render(<App />);
    await screen.findByRole("button", { name: "24h" });

    expect(pressed("24h")).toBe("true");
    expect(localStorage.getItem("netra.range")).toBe("12h");
  });

  // The host page goes to 12mo; Settings stops at 30d. A 12mo picked there
  // shows Settings' widest, pressed, and stays stored as 12mo.
  it("shows a host-page range in Settings at its widest", async () => {
    localStorage.setItem("netra.range", "12mo");
    goTo("/settings");

    render(<App />);
    await screen.findByRole("button", { name: "30 d" });

    expect(pressed("30 d")).toBe("true");
    expect(localStorage.getItem("netra.range")).toBe("12mo");
  });

  // A link is the one thing that must beat the preference: it exists to show
  // someone the view you were looking at, not the view they last chose.
  it("lets an explicit link win over the remembered choice", async () => {
    localStorage.setItem("netra.range", "24h");
    goTo("/hosts/3/graphs?range=1h");

    render(<App />);
    await screen.findByRole("button", { name: "1h" });

    expect(pressed("1h")).toBe("true");
  });

  // The events page reads its range as one of the filters rather than on its
  // own, and its own parser only recognises the four windows it OFFERS -- so
  // a link carrying 6h was discarded outright and the reader's remembered
  // choice applied instead, which is the one thing a sent link exists to
  // override. Every other page honours the same 6h (clamped); this one
  // silently dropped it.
  it("lets a link win on the events page too, clamping rather than discarding", async () => {
    localStorage.setItem("netra.range", "30d");
    goTo("/events?range=6h");

    render(<App />);
    await screen.findByRole("button", { name: "24h" });

    // 24h, not 30d: the link asked for 6h, which this page widens to 24h.
    expect(pressed("24h")).toBe("true");
    expect(pressed("30d")).toBe("false");
  });

  // The store is user-editable and also whatever an older build wrote.
  it("falls back to the default rather than erroring on a stored nonsense", async () => {
    localStorage.setItem("netra.range", "99y");
    goTo("/hosts/3/graphs");

    render(<App />);

    await screen.findByRole("button", { name: "24h" });
    expect(pressed("24h")).toBe("true");
  });
});

// The overview polls every sixty seconds for as long as a tab is open, so
// anything it does PER HOST it does per host per minute, forever. The metric
// series stopped fanning out when /api/v1/metrics landed; the container
// listing was the last call on the page that still grew with the fleet.
describe("the fleet's container listing", () => {
  const second: api.Host = { ...host, id: 4, hostname: "web-02" };

  it("asks once for every host rather than once per host", async () => {
    vi.mocked(api.getHosts).mockResolvedValue([host, second]);

    render(<App />);
    await screen.findByText("web-01");

    await waitFor(() =>
      expect(api.getFleetContainers).toHaveBeenCalledTimes(1),
    );
    expect(api.getFleetContainers).toHaveBeenCalledWith([3, 4]);
    // The per-host route still exists and the host page still uses it. What
    // must not happen is the FLEET reaching for it: that is the fan-out.
    expect(api.getContainers).not.toHaveBeenCalled();
  });

  // One request answers for the whole fleet, so a failure is all or nothing.
  // Saying nothing would be worse than it looks: an empty container list is
  // indistinguishable from a fleet running no containers.
  it("names every host as unasked when the one request fails", async () => {
    vi.mocked(api.getHosts).mockResolvedValue([host, second]);
    vi.mocked(api.getFleetContainers).mockRejectedValue(
      new ApiError(500, "boom"),
    );
    goTo("/containers");

    render(<App />);

    expect(
      await screen.findByText(/2 hosts could not be asked for containers/),
    ).toBeInTheDocument();
    // And the fleet itself is not blamed for it: a failing container call
    // must not claim the host list could not be loaded.
    expect(
      screen.queryByText(/The hosts could not be loaded/),
    ).not.toBeInTheDocument();
  });
});

// The bar is the one piece of chrome on every page, so it is also the one
// place a broken href strands a keyboard user with no way out.
describe("the top bar", () => {
  const DESTINATIONS = [
    ["Hosts", "/"],
    ["Containers", "/containers"],
    ["Events", "/events"],
    ["Agents", "/admin/hosts"],
    ["Settings", "/settings"],
  ] as const;

  it("offers every destination, each pointing at its own route", async () => {
    render(<App />);
    await screen.findByText("web-01");

    const bar = within(screen.getByRole("navigation", { name: "Primary" }));
    for (const [label, href] of DESTINATIONS) {
      expect(bar.getByRole("link", { name: label })).toHaveAttribute(
        "href",
        href,
      );
    }
  });

  // aria-current is what tells a screen reader which of four identical-looking
  // links is the page it is already on; the highlight alone says it to nobody.
  it.each(DESTINATIONS)("marks %s as the current page", async (label, path) => {
    goTo(path);

    render(<App />);
    const bar = within(
      await screen.findByRole("navigation", { name: "Primary" }),
    );

    expect(bar.getByRole("link", { name: label })).toHaveAttribute(
      "aria-current",
      "page",
    );
    // Exactly one, or "you are here" means nothing.
    expect(
      bar
        .getAllByRole("link")
        .filter((a) => a.getAttribute("aria-current") === "page"),
    ).toHaveLength(1);
  });

  // The bar names the page right above it, so the page does not again; the
  // heading stays for whoever navigates by headings.
  it.each(DESTINATIONS)("draws no title on %s", async (label, path) => {
    goTo(path);
    render(<App />);

    expect(
      await screen.findByRole("heading", { level: 1, name: label }),
    ).toHaveClass("sr-only");
  });

  // Hosts and Containers were one route with a different query string, and
  // the rail could not decide between them on route.name alone -- both lit up
  // and "you are here" stopped meaning anything. They are two routes now, and
  // this is what holds that: the container list marks Containers and only
  // Containers.
  it("marks Containers, not Hosts, on the container list", async () => {
    goTo("/containers");

    render(<App />);
    const bar = within(
      await screen.findByRole("navigation", { name: "Primary" }),
    );

    expect(bar.getByRole("link", { name: "Containers" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(bar.getByRole("link", { name: "Hosts" })).not.toHaveAttribute(
      "aria-current",
    );
  });

  // A detail page is not its own destination -- there is no glyph for one
  // host -- so it marks the list it came out of. Marking nothing left the bar
  // saying "nowhere" on the two pages a reader spends the most time in.
  //
  // "true", not "page": the link points at the LIST, and announcing it as the
  // current page would tell a screen-reader user that the one link they need
  // from a detail page is the page they are already on.
  it.each([
    ["/hosts/3/overview", "Hosts"],
    ["/containers/3/web", "Containers"],
  ])("marks the list a detail page came out of (%s)", async (path, label) => {
    goTo(path);

    render(<App />);
    const bar = within(
      await screen.findByRole("navigation", { name: "Primary" }),
    );

    expect(bar.getByRole("link", { name: label })).toHaveAttribute(
      "aria-current",
      "true",
    );
    // Marked once, whichever token it is: two entries claiming "you are here"
    // says nothing, and no entry saying it is what this replaced.
    expect(
      bar.getAllByRole("link").filter((a) => a.hasAttribute("aria-current")),
    ).toHaveLength(1);
  });

  // Sign-out is the one bar item that is not a link, and the distinction is
  // load-bearing: POST /logout is what clears the cookie, and a GET would let
  // anything that follows links end the session. The form's method and action
  // are the whole feature, so they are what this pins.
  it("signs out by posting to the route that clears the session", async () => {
    render(<App />);
    await screen.findByText("web-01");

    const button = screen.getByRole("button", { name: "Log out" });

    expect(button).toHaveAttribute("type", "submit");
    const form = button.closest("form");
    expect(form).toHaveAttribute("action", "/logout");
    expect(form?.getAttribute("method")?.toLowerCase()).toBe("post");
  });

  it("names who is logged in", async () => {
    render(<App />);

    expect(await screen.findByTitle("Logged in as jan")).toHaveTextContent(
      "jan",
    );
  });

  // The app outlives a session: the login page is one of its routes, so the
  // name in the bar has to be asked for again behind it.
  it("names the next person after a login, not the last one", async () => {
    goTo("/login");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 200 })),
    );
    try {
      render(<App />);
      expect(api.getMe).not.toHaveBeenCalled();
      vi.mocked(api.getMe).mockResolvedValue({ name: "admin" });

      await userEvent.type(screen.getByLabelText("Admin token"), "s3cret");
      await userEvent.click(screen.getByRole("button", { name: "Log in" }));

      expect(
        await screen.findByTitle("Logged in as admin"),
      ).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // The name is an extra: an older hub without the route, or one failed
  // request, must not take the bar or the page with it.
  it("keeps the bar without a name when nobody can be named", async () => {
    vi.mocked(api.getMe).mockRejectedValue(new ApiError(404, "not found"));
    render(<App />);
    await screen.findByText("web-01");

    expect(api.getMe).toHaveBeenCalled();
    expect(screen.queryByTitle(/Logged in as/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Log out" })).toBeInTheDocument();
  });

  // The wordmark is the only way home now that the first nav item is not the
  // whole answer -- and it is the one place the app says its own name.
  it("takes the wordmark home", async () => {
    goTo("/settings");
    render(<App />);

    expect(await screen.findByRole("link", { name: "Netra" })).toHaveAttribute(
      "href",
      "/",
    );
  });

  // Five tabs of this app all read "netra" in the tab strip, and so did every
  // bookmark and history entry, because index.html sets one static title and
  // nothing ever changed it.
  it("names the page in the tab title", async () => {
    goTo("/events");
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Events" });

    expect(document.title).toBe("Netra · Events");
  });

  // The host page names its host, then its tab, once the host poll lands.
  it("names the host and the tab on a host page", async () => {
    goTo("/hosts/3/overview");
    render(<App />);
    await screen.findByText("web-01");

    await waitFor(() =>
      expect(document.title).toBe("Netra · web-01 · Overview"),
    );
  });

  // The bar precedes the content in DOM order on every page, so the skip
  // link is the only thing between a keyboard user and walking the whole nav.
  it("keeps a skip link that resolves to the main region", async () => {
    render(<App />);
    await screen.findByText("web-01");

    expect(
      screen.getByRole("link", { name: "Skip to content" }),
    ).toHaveAttribute("href", "#main");
    expect(screen.getByRole("main")).toHaveAttribute("id", "main");
  });
});

// The chart page has more than one way in, so Back has more than one place
// to go. It was hardcoded to the host's Graphs tab -- correct while that
// tab was the only entrance, and wrong the moment the fleet row's traffic
// cell started linking here: it dropped the reader a level DEEPER than
// where they started, on a page they had never seen.
describe("the old chart-page URL", () => {
  beforeEach(() => {
    vi.mocked(api.getHost).mockResolvedValue({
      ...host,
    } as unknown as api.HostDetail);
    vi.mocked(api.getMetrics).mockResolvedValue({
      family: "net",
      tier: "raw",
      step_s: 60,
      window: { from: "2026-08-10T00:00:00Z", to: "2026-08-10T01:00:00Z" },
      requested_window: {
        from: "2026-08-10T00:00:00Z",
        to: "2026-08-10T01:00:00Z",
      },
      warnings: [],
      key_columns: ["iface"],
      columns: ["rx_bytes", "tx_bytes"],
      series: [],
      truncated: false,
    } as unknown as api.MetricsResponse);
  });

  // A chart opens in place or not at all, so it has no URL of its own to land
  // on. The links readers have already sent must still arrive somewhere
  // true rather than on "no such page": the subject tab that draws that
  // chart. host-traffic is a network panel, so Network is the answer -- it
  // used to be Graphs for every slug alike, because Graphs held them all.
  it("lands on the tab drawing that chart rather than a not-found page", async () => {
    goTo("/hosts/3/chart/host-traffic?range=6h&from=fleet");
    render(<App />);

    // The tabs are real links carrying aria-current, not ARIA tabs -- see
    // Tabs.tsx.
    const network = await screen.findByRole("link", { name: "Network" });
    expect(network).toHaveAttribute("aria-current", "page");
  });
});

// usePoll keeps the last data and hands over the error; a page that dropped
// the error said "No hosts yet" over a hub nobody could reach, and called
// every host offline three minutes into an outage.
describe("a failed poll", () => {
  const down = new ApiError(502, "bad gateway");
  const container = (key: string): api.Container =>
    ({
      id: 1,
      container_key: key,
      name: key,
      image: `img-${key}`,
      labels: null,
      agent_id: 1,
      last_seen: new Date().toISOString(),
    }) as unknown as api.Container;
  const series = (key: string) =>
    ({
      family: "container",
      tier: "raw",
      step_s: 60,
      window: { from: "2026-08-10T00:00:00Z", to: "2026-08-10T00:01:00Z" },
      requested_window: {
        from: "2026-08-10T00:00:00Z",
        to: "2026-08-10T00:01:00Z",
      },
      warnings: [],
      key_columns: ["container_key"],
      columns: ["cpu_pct"],
      series: [
        { key: { container_key: key }, points: [[1_786_320_000_000, 4]] },
      ],
      truncated: false,
    }) as unknown as api.MetricsResponse;

  const SCREENS = [
    ["/", "web-01", "No hosts yet"],
    ["/containers", "web", "Nothing matches"],
    ["/events", "nginx", "No events"],
    ["/containers/3/web", "img-web", "No such container"],
  ] as const;

  /** Fails, or answers, the request each of the four screens stands on. */
  function hub(up: boolean) {
    const seen = new Date().toISOString();
    if (up) {
      vi.mocked(api.getHosts).mockResolvedValue([{ ...host, last_seen: seen }]);
      vi.mocked(api.getHost).mockResolvedValue({
        ...host,
        last_seen: seen,
      } as unknown as api.HostDetail);
    } else {
      vi.mocked(api.getHosts).mockRejectedValue(down);
      vi.mocked(api.getHost).mockRejectedValue(down);
    }
  }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.getFleetContainers).mockResolvedValue(
      new Map([[3, [container("web")]]]),
    );
    vi.mocked(api.getContainers).mockResolvedValue([container("web")]);
    vi.mocked(api.getMetrics).mockResolvedValue(series("web"));
    vi.mocked(api.getEvents).mockResolvedValue([
      {
        id: "e:1",
        host_id: 3,
        hostname: "web-01",
        ts: new Date().toISOString(),
        type: "package",
        subject: "nginx",
        detail: { action: "install" },
        severity: "critical",
      },
    ]);
  });
  afterEach(() => vi.useRealTimers());

  it.each(SCREENS)(
    "shows an error with a retry on the first load of %s",
    async (path, content, empty) => {
      hub(false);
      goTo(path);
      render(<App />);

      expect(await screen.findByText("bad gateway")).toBeInTheDocument();
      expect(screen.queryByText(empty)).toBeNull();

      hub(true);
      await userEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(
        (await screen.findAllByText(new RegExp(content))).length,
      ).toBeGreaterThan(0);
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    },
  );

  it.each(SCREENS)(
    "keeps the data of %s, and its clock, on a later failure",
    async (path, content) => {
      hub(true);
      goTo(path);
      render(<App />);
      await screen.findAllByText(new RegExp(content));
      expect(screen.queryByText(/stopped refreshing/)).toBeNull();

      hub(false);
      // Well past the three minutes that make a host offline.
      await act(async () => {
        vi.advanceTimersByTime(10 * 60_000);
      });

      expect(
        await screen.findByText(
          "These readings have stopped refreshing: bad gateway",
        ),
      ).toHaveAttribute("role", "alert");
      expect(screen.getAllByText(new RegExp(content)).length).toBeGreaterThan(
        0,
      );
      // The fleet row says it with a mark, the other pages with a word; the
      // events page offers "silent" as a filter.
      const dead = /offline|last reported|silent/i;
      expect(screen.queryByText(dead, { ignore: "option" })).toBeNull();
      expect(screen.queryByRole("img", { name: dead })).toBeNull();
    },
  );

  // An expired session is the redirect's to answer.
  it("draws no error for a 401", async () => {
    vi.mocked(api.getHosts).mockRejectedValue(
      new ApiError(401, "unauthorized"),
    );
    render(<App />);

    await waitFor(() => expect(window.location.pathname).toBe("/login"));
    expect(screen.queryByText("unauthorized")).toBeNull();
  });

  it("never shows one container's page under another", async () => {
    hub(true);
    vi.mocked(api.getContainers).mockResolvedValue([
      container("web"),
      container("db"),
    ]);
    goTo("/containers/3/web");
    render(<App />);
    await screen.findAllByText(/img-web/);

    // The listing carries both, so only the held metrics could be wrong: the
    // second container's page must wait for its own.
    let land: (res: api.MetricsResponse) => void = () => {};
    vi.mocked(api.getMetrics).mockReturnValue(
      new Promise((resolve) => {
        land = resolve;
      }),
    );
    await act(async () => {
      window.history.pushState(null, "", "/containers/3/db");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText(/img-/)).toBeNull();

    await act(async () => land(series("db")));
    expect((await screen.findAllByText(/img-db/)).length).toBeGreaterThan(0);
  });
});
