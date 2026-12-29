import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { Event } from "../../../lib/api";
import type { HostRow } from "../../fleet/hostColumns";
import { foldPackageRuns } from "../packageRuns";
import { ReadingLanes } from "./ReadingLanes";

const FROM = Date.parse("2026-08-10T00:00:00Z");
const HOUR = 3_600_000;
const WIDTH = 904;

function makeRow(over: Partial<HostRow> = {}): HostRow {
  return {
    id: 1,
    hostname: "web-01",
    // Four hours, a reading per hour.
    window: {
      from: new Date(FROM).toISOString(),
      to: new Date(FROM + 4 * HOUR).toISOString(),
    },
    last_seen: new Date().toISOString(),
    cpu_total: 42,
    mem_used: 4e9,
    mem_total: 16e9,
    memory_installed: null,
    uptime_s: 100,
    threads: 8,
    reporting: [10, 20, 30, 40, 42],
    memUsed: [8e9, 8e9, 8e9, 4e9, 4e9],
    rx: [1e6, 2e6, 3e6, 4e6, 5e6],
    tx: [1e6, 1e6, 1e6, 1e6, 1e6],
    net_rx_bytes: 5e6,
    net_tx_bytes: 1e6,
    fullest: { mount: "/data", pct: 88, series: [80, 82, 84, 86, 88] },
    ...over,
  };
}

function event(hours: number, over: Partial<Event> = {}): Event {
  return {
    id: `e:${hours}`,
    host_id: 1,
    hostname: "web-01",
    ts: new Date(FROM + hours * HOUR).toISOString(),
    type: "disk_error",
    subject: "sda",
    detail: null,
    severity: "critical",
    ...over,
  };
}

/** The lanes' figures, top to bottom. */
const figures = () =>
  [...document.querySelectorAll(".lane-head")].map((el) => el.textContent);

const lanes = () => screen.getByRole("region", { name: "Readings" });

describe("ReadingLanes", () => {
  beforeEach(() => {
    // jsdom lays nothing out: the plots start at x 0 and are WIDTH wide.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: WIDTH,
      height: 92,
    } as DOMRect);
  });
  afterEach(() => vi.restoreAllMocks());

  it("reads all four at the moment under the pointer, and now after it", () => {
    render(<ReadingLanes row={makeRow()} range="6h" />);
    expect(screen.getByRole("heading")).toHaveTextContent("Readings now");
    expect(figures()[0]).toContain("42%");

    // The second of five buckets.
    fireEvent.pointerMove(lanes(), { clientX: 2 + (WIDTH - 4) * 0.25 });
    expect(screen.getByRole("heading").textContent).toMatch(/^Readings at /);
    const [cpu, memory, disk, traffic] = figures();
    expect(cpu).toContain("20%");
    expect(memory).toContain("50%");
    expect(disk).toContain("82%");
    expect(traffic).toContain("2 MB/s");
    expect(document.querySelector(".lanes-cursor")).not.toBeNull();

    fireEvent.pointerLeave(lanes());
    expect(screen.getByRole("heading")).toHaveTextContent("Readings now");
    expect(figures()[0]).toContain("42%");
  });

  it("reads now while the pointer is over the names, not the plots", () => {
    render(<ReadingLanes row={makeRow()} range="6h" />);
    fireEvent.pointerMove(lanes(), { clientX: -40 });
    expect(screen.getByRole("heading")).toHaveTextContent("Readings now");
  });

  it("draws four plain charts, none of them a button", () => {
    render(<ReadingLanes row={makeRow()} range="6h" />);
    expect(document.querySelectorAll(".lane-plot svg.spark")).toHaveLength(4);
    expect(screen.queryByRole("button")).toBeNull();
  });

  // The host's own gauge has moved on since the last bucket was filled.
  it("prints the current CPU, or the last bucket when it is not live", () => {
    const row = makeRow({ cpu_total: 77 });
    const { rerender } = render(<ReadingLanes row={row} range="6h" />);
    expect(figures()[0]).toContain("77%");

    rerender(<ReadingLanes row={row} range="6h" live={false} />);
    expect(figures()[0]).toContain("42%");
  });

  // Under a fleet row the lanes name their host, until a moment is read.
  it("takes a heading and an id from whoever opened it", () => {
    render(
      <ReadingLanes
        row={makeRow()}
        range="6h"
        title="Readings of web-01"
        id="lanes-1"
      />,
    );
    expect(lanes()).toHaveAttribute("id", "lanes-1");
    expect(screen.getByRole("heading")).toHaveTextContent("Readings of web-01");
    fireEvent.pointerMove(lanes(), { clientX: 2 + (WIDTH - 4) * 0.25 });
    expect(screen.getByRole("heading").textContent).toMatch(/^Readings at /);
  });

  // What went wrong and what was changed on the machine. An ordinary restart
  // is neither, and a line for each would bury the ones that matter.
  it("draws a line for trouble and for package runs, for nothing else", () => {
    render(
      <ReadingLanes
        row={makeRow()}
        range="6h"
        items={foldPackageRuns([
          event(1),
          event(2, { type: "hub", severity: "info" }),
          event(3, {
            type: "package",
            severity: "info",
            subject: "curl",
            detail: { action: "upgrade" },
          }),
        ])}
      />,
    );
    const marks = [...document.querySelectorAll(".lanes-mark")];
    expect(marks.map((m) => m.className)).toEqual([
      "lanes-mark critical",
      "lanes-mark info",
    ]);
  });

  // The last bucket is up to a step old, and what happened since is what the
  // reader came for.
  it("keeps an event newer than the last bucket at the right edge", () => {
    render(
      <ReadingLanes
        row={makeRow()}
        range="6h"
        items={foldPackageRuns([event(4.01), event(-1)])}
      />,
    );
    const marks = document.querySelectorAll<HTMLElement>(".lanes-mark");
    expect(marks).toHaveLength(1);
    expect(marks[0]!.querySelector("span")).toHaveClass("left");
  });
});
