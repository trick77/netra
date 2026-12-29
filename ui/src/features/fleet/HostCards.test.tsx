import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HostCards, orderCards } from "./HostCards";
import type { HostRow } from "./hostColumns";

function makeRow(overrides: Partial<HostRow> = {}): HostRow {
  return {
    id: 1,
    hostname: "web-01",
    window: null,
    last_seen: new Date().toISOString(),
    cpu_total: 42,
    mem_used: 4_000_000_000,
    mem_total: 16_000_000_000,
    memory_installed: null,
    uptime_s: 864_000,
    threads: 4,
    reporting: [10, 12, 11],
    memUsed: [3e9, 3.5e9, 4e9],
    rx: [1e6, 2e6],
    tx: [5e5, 6e5],
    net_rx_bytes: 1.5e6,
    net_tx_bytes: 5.5e5,
    fullest: { mount: "/data", pct: 40 },
    ...overrides,
  };
}

const names = (rows: readonly HostRow[]) => rows.map((r) => r.hostname);

describe("orderCards", () => {
  const rows = [
    makeRow({ id: 1, hostname: "c", reporting: [5] }),
    makeRow({ id: 2, hostname: "a", reporting: [90] }),
    makeRow({ id: 3, hostname: "b", reporting: [40] }),
  ];

  it("leads with critical, then warning, and keeps the rest in order", () => {
    const mark = (r: HostRow) =>
      r.hostname === "b" ? "critical" : r.hostname === "a" ? "warning" : null;
    expect(names(orderCards(rows, "status", "24h", mark))).toEqual([
      "b",
      "a",
      "c",
    ]);
  });

  it("orders names ascending and readings descending", () => {
    const none = () => null;
    expect(names(orderCards(rows, "name", "24h", none))).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(names(orderCards(rows, "cpu", "24h", none))).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("puts a host with no reading last, whichever way", () => {
    const quiet = makeRow({
      id: 4,
      hostname: "z",
      last_seen: "2020-01-01T00:00:00Z",
    });
    expect(
      names(orderCards([quiet, ...rows], "cpu", "24h", () => null)).at(-1),
    ).toBe("z");
  });

  it("judges a reading's age on the clock it is given", () => {
    const now = new Date(Date.now() - 5 * 60_000);
    const last_seen = new Date(now.getTime() - 10_000).toISOString();
    const frozen = rows.map((r) => ({ ...r, last_seen }));
    expect(names(orderCards(frozen, "cpu", "24h", () => null, now))).toEqual([
      "a",
      "b",
      "c",
    ]);
  });
});

describe("HostCards", () => {
  it("draws one card per host, with all four readings named", () => {
    render(<HostCards rows={[makeRow()]} range="24h" />);

    const card = screen.getByRole("article", { name: "web-01" });
    const labels = [...card.querySelectorAll(".treading-head .k")].map(
      (k) => k.textContent,
    );
    expect(labels).toEqual(["CPU", "Memory", "Filesystem", "Traffic"]);
  });

  // A failed poll freezes the page's clock at the last answer.
  it("keeps the readings while the clock is frozen", () => {
    const now = new Date(Date.now() - 5 * 60_000);
    const last_seen = new Date(now.getTime() - 10_000).toISOString();
    const figures = () =>
      ["CPU now", "Memory now"].map(
        (name) => screen.queryAllByLabelText(name, { exact: false }).length > 0,
      );

    const { rerender } = render(
      <HostCards rows={[makeRow({ last_seen })]} range="24h" now={now} />,
    );
    expect(figures()).toEqual([true, true]);

    // On the live clock the same host is silent and shows none.
    rerender(<HostCards rows={[makeRow({ last_seen })]} range="24h" />);
    expect(figures()).toEqual([false, false]);
  });

  describe("opening a host", () => {
    const two = [
      makeRow({ id: 1, hostname: "web-01" }),
      makeRow({ id: 2, hostname: "db-01" }),
    ];
    const card = (host: string) => screen.getByRole("article", { name: host });
    const chart = (host: string, reading: string) =>
      screen.getByRole("button", { name: `Readings for ${host}: ${reading}` });
    const lanes = () => screen.queryAllByRole("region", { name: "Readings" });

    afterEach(() => vi.restoreAllMocks());

    // The host's gauge says 42, the series' last bucket 11.
    it("prints the closed card's CPU figure in the lane", async () => {
      const user = userEvent.setup();
      render(<HostCards rows={two} range="24h" />);
      const figure = () =>
        within(card("web-01")).getByRole("img", { name: /^CPU now/ });
      expect(figure()).toHaveAccessibleName("CPU now 11 %");

      await user.click(chart("web-01", "CPU"));
      expect(lanes()).toHaveLength(1);
      expect(figure()).toHaveAccessibleName("CPU now 11 %");
    });

    it("draws the lanes in place of the card's four charts", async () => {
      const user = userEvent.setup();
      render(<HostCards rows={two} range="24h" />);
      await user.click(chart("web-01", "Traffic"));

      expect(card("web-01")).toHaveClass("hcard", "open");
      expect(card("db-01")).not.toHaveClass("open");
      expect(card("web-01").querySelectorAll(".lane")).toHaveLength(4);
      expect(card("web-01").querySelector(".treading")).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();

      const collapse = within(card("web-01")).getByRole("button");
      expect(collapse).toHaveAccessibleName("Collapse");
      expect(collapse).toHaveAttribute("aria-expanded", "true");
      expect(collapse).toHaveFocus();
    });

    it("closes from Collapse, and hands the focus back to a chart", async () => {
      const user = userEvent.setup();
      render(<HostCards rows={two} range="24h" />);
      await user.click(chart("web-01", "CPU"));
      await user.click(screen.getByRole("button", { name: "Collapse" }));

      expect(lanes()).toHaveLength(0);
      expect(card("web-01")).not.toHaveClass("open");
      expect(chart("web-01", "CPU")).toHaveFocus();
    });

    it("passes over a chart that cannot take the focus", async () => {
      // The charts are drawn anew on closing, so the CPU one is refused by
      // name; jsdom would focus it even hidden.
      const focus = HTMLElement.prototype.focus;
      vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
        this: HTMLElement,
        options,
      ) {
        if (this.getAttribute("aria-label") !== "Readings for web-01: CPU")
          focus.call(this, options);
      });
      const user = userEvent.setup();
      render(<HostCards rows={two} range="24h" />);
      await user.click(chart("web-01", "Traffic"));
      await user.click(screen.getByRole("button", { name: "Collapse" }));
      expect(lanes()).toHaveLength(0);
      expect(chart("web-01", "Memory")).toHaveFocus();
    });

    it("closes on Escape, on the button and inside the lanes", async () => {
      const user = userEvent.setup();
      render(<HostCards rows={two} range="24h" />);
      await user.click(chart("web-01", "CPU"));
      await user.keyboard("{Escape}");
      expect(lanes()).toHaveLength(0);

      await user.click(chart("web-01", "CPU"));
      // The button down and no click, as at the start of a text selection.
      await user.pointer({
        keys: "[MouseLeft>]",
        target: within(lanes()[0]!).getByRole("heading"),
      });
      expect(card("web-01")).toHaveFocus();
      await user.keyboard("{Escape}");
      expect(lanes()).toHaveLength(0);
      expect(chart("web-01", "CPU")).toHaveFocus();
    });

    it("closes on a press on the open card's ground, not on its link", async () => {
      const user = userEvent.setup();
      render(<HostCards rows={two} range="24h" />);
      await user.click(chart("web-01", "CPU"));
      await user.click(
        within(card("web-01")).getByRole("link", { name: /web-01/ }),
      );
      expect(lanes()).toHaveLength(1);

      await user.click(within(lanes()[0]!).getByRole("heading"));
      expect(lanes()).toHaveLength(0);
      expect(chart("web-01", "CPU")).toHaveFocus();

      await user.click(chart("web-01", "CPU"));
      expect(lanes()).toHaveLength(1);
    });

    it("closes on a press on the open card's head, beside its name", async () => {
      const user = userEvent.setup();
      const location = "Roubaix, France";
      render(<HostCards rows={[makeRow({ location })]} range="24h" />);
      for (const target of [
        () => card("web-01").querySelector("header")!,
        () => screen.getByText(location),
      ]) {
        await user.click(chart("web-01", "CPU"));
        expect(lanes()).toHaveLength(1);
        // The link does not reach over the line, so its hover is its own.
        expect(screen.getByText(location)).toHaveAttribute("title", location);
        await user.click(target());
        expect(lanes()).toHaveLength(0);
      }
    });

    it("keeps one card open", async () => {
      const user = userEvent.setup();
      render(<HostCards rows={two} range="24h" />);
      await user.click(chart("web-01", "CPU"));
      await user.click(chart("db-01", "CPU"));
      expect(lanes()).toHaveLength(1);
      expect(card("db-01")).toHaveClass("open");
    });
  });

  it("shows the empty state, not an empty grid, with no hosts", () => {
    render(<HostCards rows={[]} range="24h" />);
    expect(screen.queryByRole("article")).toBeNull();
    expect(screen.getByText(/no hosts/i)).toBeInTheDocument();
  });
});
