import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MetricsResponse } from "../../../lib/api";
import { ABSENT } from "../../../lib/format";
import { Chart } from "../../../ui/charts/Chart";
import { NETWORK_GROUPS } from "../chartSpecs";
import { PairRows } from "./PairRows";

vi.mock("../../../ui/charts/Chart", async (original) => {
  const actual = await original<typeof import("../../../ui/charts/Chart")>();
  return { ...actual, Chart: vi.fn(actual.Chart) };
});

/** What the chart of this name was last drawn from. */
function drawn(label: string) {
  const { series, mark, max, mirrorPeak } = vi
    .mocked(Chart)
    .mock.calls.map(([props]) => props)
    .filter((props) => props.label === label)
    .at(-1)!;
  return { series, mark, max, mirrorPeak };
}

const at = (i: number) => Date.parse(`2026-08-10T00:0${i}:00Z`);
const net = {
  family: "net",
  tier: "raw",
  step_s: 60,
  window: { from: "2026-08-10T00:00:00Z", to: "2026-08-10T00:03:00Z" },
  requested_window: {
    from: "2026-08-10T00:00:00Z",
    to: "2026-08-10T00:03:00Z",
  },
  warnings: [],
  key_columns: ["iface"],
  columns: ["rx_bytes", "tx_bytes"],
  series: [
    {
      key: { iface: "eth0" },
      points: [
        [at(0), 1000, 200],
        [at(1), 2000, 300],
        [at(2), 3000, 400],
      ],
    },
    {
      key: { iface: "eth1" },
      points: [
        [at(0), 10, 20],
        [at(1), 10, 20],
        [at(2), 10, 20],
      ],
    },
    // Idle all window: no row
    {
      key: { iface: "eth2" },
      points: [
        [at(0), 0, 0],
        [at(1), 0, 0],
        [at(2), 0, 0],
      ],
    },
  ],
  truncated: false,
} as unknown as MetricsResponse;

const group = NETWORK_GROUPS.find((g) => g.form === "pairs")!;

describe("PairRows", () => {
  it("draws a row per carrying interface with its latest in and out", () => {
    render(<PairRows group={group} sources={{ net }} />);
    const rows = screen.getAllByRole("row").slice(1);
    expect(
      rows.map((r) => within(r).getByRole("rowheader").textContent),
    ).toEqual(["eth0", "eth1"]);
    expect(rows[0]).toHaveTextContent("3 kB/s");
    expect(rows[0]).toHaveTextContent("400 B/s");
  });

  it("says why when there is nothing to draw", () => {
    render(<PairRows group={group} sources={{ net: null }} />);
    expect(
      screen.getByText("No data has been read for this family yet."),
    ).toBeInTheDocument();
  });

  // A link on a host that stopped reporting has no current rate: the newest
  // bucket is a gap, and the row says so rather than printing an old one.
  it("prints no rate for an interface whose newest bucket is empty", () => {
    const stopped = {
      ...net,
      series: [
        {
          key: { iface: "eth0" },
          points: [
            [at(0), 1000, 200],
            [at(1), 2000, 300],
          ],
        },
      ],
    } as unknown as MetricsResponse;
    render(<PairRows group={group} sources={{ net: stopped }} />);
    const row = screen.getAllByRole("row")[1]!;
    expect(row).not.toHaveTextContent("kB/s");
    expect(row).toHaveTextContent(ABSENT);
  });

  it("expands a row into that interface's own pair", async () => {
    render(<PairRows group={group} sources={{ net }} />);
    const row = screen.getAllByRole("row")[2]!;
    const button = within(row).getByRole("button", { name: /^Expand .*eth1$/ });
    await userEvent.click(button);

    expect(button).toHaveAttribute("aria-expanded", "true");
    const opened = row.nextElementSibling!;
    expect(opened).toHaveClass("xp-row");
    const figure = within(opened as HTMLElement).getByRole("group");
    expect(screen.queryByRole("dialog")).toBeNull();
    const expanded = drawn(figure.getAttribute("aria-label")!);
    expect(expanded).toEqual(drawn("eth1 traffic over time"));
    expect(expanded.mark).toBe("mirror");
    expect(expanded.series.map((s) => s.name)).toEqual(["eth1 in", "eth1 out"]);
    // eth0's peaks: the quiet link stays low in its own figure too, under an
    // axis that says so.
    expect(expanded.mirrorPeak).toEqual({ up: 3000, down: 400 });
    expect(
      [...figure.querySelectorAll('[data-axis-label="y"]')].map(
        (el) => el.textContent,
      ),
    ).toContain("2 kB/s");
    // The unit stands on the readings, not a second time beside the title.
    expect(figure.querySelector(".u")).toBeNull();

    await userEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector(".xp-row")).toBeNull();
  });
});
