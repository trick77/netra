import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { ChartCursorProvider, indexAt, timeAt } from "./cursor";
import { ChartPanel, type Band } from "./ChartPanel";

const window1h = {
  from: "2026-08-10T00:00:00Z",
  to: "2026-08-10T01:00:00Z",
};
const from = Date.parse(window1h.from);
const MIN = 60_000;

describe("timeAt and indexAt", () => {
  it("spread the buckets evenly across the window and back", () => {
    // 61 buckets over an hour: one a minute, both ends included
    expect(timeAt(0, window1h, 61)).toBe(from);
    expect(timeAt(60, window1h, 61)).toBe(from + 60 * MIN);
    expect(indexAt(from + 30 * MIN, window1h, 61)).toBe(30);
    // The nearest bucket, not the one before
    expect(indexAt(from + 30 * MIN + 40_000, window1h, 61)).toBe(31);
  });

  it("map one moment to each chart's own bucket", () => {
    // The same instant in a chart with half the resolution
    expect(indexAt(from + 30 * MIN, window1h, 31)).toBe(15);
  });

  it("place nothing outside the window or without one", () => {
    expect(indexAt(from - MIN, window1h, 61)).toBeNull();
    expect(indexAt(from + 61 * MIN, window1h, 61)).toBeNull();
    expect(indexAt(null, window1h, 61)).toBeNull();
    expect(indexAt(from, null, 61)).toBeNull();
    expect(indexAt(from, window1h, 1)).toBeNull();
    expect(timeAt(0, null, 61)).toBeNull();
    expect(timeAt(0, { from: "x", to: "y" }, 61)).toBeNull();
  });
});

// jsdom does no layout, so every element measures 0x0 and Chart ignores the
// pointer. Give every chart a 260x112 box at the origin.
let rect: ReturnType<typeof vi.spyOn>;
const box = (width: number) =>
  ({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: 112,
    width,
    height: 112,
    toJSON: () => ({}),
  }) as DOMRect;
beforeEach(() => {
  rect = vi
    .spyOn(Element.prototype, "getBoundingClientRect")
    .mockReturnValue(box(260));
});
afterEach(() => rect.mockRestore());

const line = (name: string, color: string, values: number[]): Band => ({
  name,
  color,
  values,
});

function panels() {
  return render(
    <ChartCursorProvider>
      <ChartPanel
        title="CPU"
        series={[line("busy", "var(--s1)", [10, 20, 30, 40, 50])]}
        fmt={(n) => (n === null ? "-" : `${n}%`)}
        window={window1h}
      />
      <ChartPanel
        title="Disk"
        series={[
          {
            ...line("read", "var(--s1)", [1, 2, 3, 4, 5]),
            band: [9, 9, 9, 9, 9],
          },
          line("write", "var(--s2)", [5, 4, 3, 2, 1]),
        ]}
        stacked
        fmt={(n) => (n === null ? "-" : String(n))}
        window={window1h}
      />
    </ChartCursorProvider>,
  );
}

function svgOf(title: string) {
  return within(screen.getByRole("region", { name: `${title} chart` }))
    .getAllByRole("img")
    .find((el) => el.tagName.toLowerCase() === "svg")!;
}

function legendOf(title: string) {
  return screen
    .getByRole("region", { name: `${title} chart` })
    .querySelector<HTMLElement>(".legend")!;
}

function headerOf(title: string) {
  return screen
    .getByRole("region", { name: `${title} chart` })
    .querySelector<HTMLElement>(".t")!;
}

describe("a section's shared cursor", () => {
  it("draws the crosshair and reads the moment out in every chart", () => {
    // Given two panels in one section
    const { container } = panels();

    // When the pointer moves over the middle of the CPU chart
    fireEvent.pointerMove(svgOf("CPU"), { clientX: 154, clientY: 50 });

    // Then both charts draw a crosshair at that moment
    expect(container.querySelectorAll("[data-cursor]")).toHaveLength(2);
    // and both read it out, the one with a legend there
    expect(headerOf("CPU")).toHaveTextContent("busy 30%");
    expect(legendOf("Disk")).toHaveTextContent("write 3");
    // but only the hovered panel announces them
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(headerOf("CPU")).toContainElement(screen.getByRole("status"));
  });

  it("reads every series and its peak out in the legend, the total above", () => {
    panels();
    // Idle, the latest: what the header's current value is taken from
    expect(legendOf("Disk")).toHaveTextContent("read 5 peak 9write 1");

    fireEvent.pointerMove(svgOf("Disk"), { clientX: 154, clientY: 50 });
    expect(legendOf("Disk")).toHaveTextContent("read 3 peak 9write 3");
    expect(headerOf("Disk")).toHaveTextContent(/^Disk\d\d:\d\dtotal 6$/);
    // The header announces the moment; the legend is no live region
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(headerOf("Disk")).toContainElement(screen.getByRole("status"));

    fireEvent.pointerLeave(svgOf("Disk"));
    expect(legendOf("Disk")).toHaveTextContent("read 5 peak 9write 1");
  });

  it("leaves the header of a legend panel that is no stack the time", () => {
    render(
      <ChartPanel
        title="Latency"
        series={[
          line("handshake", "var(--s1)", [1, 2, 3, 4, 5]),
          line("round trip", "var(--s2)", [6, 7, 8, 9, 10]),
        ]}
        window={window1h}
      />,
    );
    fireEvent.pointerMove(svgOf("Latency"), { clientX: 154, clientY: 50 });
    expect(headerOf("Latency")).toHaveTextContent(/^Latency\d\d:\d\d$/);
    expect(legendOf("Latency")).toHaveTextContent("handshake 3round trip 8");
  });

  it("keeps the unit on the readings, hovered or not", () => {
    const [a, b] = [
      line("handshake", "var(--s1)", [1, 2, 3, 4, 5]),
      line("round trip", "var(--s2)", [6, 7, 8, 9, 10]),
    ];
    render(
      <>
        <ChartPanel
          title="Latency"
          unit="ms"
          series={[a, b]}
          window={window1h}
        />
        <ChartPanel
          title="Retransmits"
          unit="/s"
          fmt={(n) => (n === null ? "-" : n.toFixed(1))}
          series={[a]}
          window={window1h}
        />
      </>,
    );
    expect(legendOf("Latency")).toHaveTextContent(
      "handshake 5 msround trip 10 ms",
    );
    expect(headerOf("Retransmits")).toHaveTextContent("5.0/s");

    fireEvent.pointerMove(svgOf("Latency"), { clientX: 154, clientY: 50 });
    expect(legendOf("Latency")).toHaveTextContent(
      "handshake 3 msround trip 8 ms",
    );
    fireEvent.pointerMove(svgOf("Retransmits"), { clientX: 154, clientY: 50 });
    expect(headerOf("Retransmits")).toHaveTextContent("handshake 3.0 /s");
  });

  it("names what fits in the header where many series go without a legend", () => {
    render(
      <ChartPanel
        title="Cores"
        series={Array.from({ length: 9 }, (_, i) =>
          line(`core ${i}`, "var(--s1)", [1, 2, 3, 4, 5]),
        )}
        legend={false}
        window={window1h}
      />,
    );
    fireEvent.pointerMove(svgOf("Cores"), { clientX: 154, clientY: 50 });
    expect(headerOf("Cores")).toHaveTextContent(/core 0 3.*\d more$/);
  });

  it("puts the readings where the current value stood, and back", () => {
    panels();
    expect(headerOf("CPU")).toHaveTextContent("CPU50%");

    fireEvent.pointerMove(svgOf("CPU"), { clientX: 154, clientY: 50 });
    expect(headerOf("CPU")).toHaveTextContent("busy 30%");
    expect(headerOf("CPU")).not.toHaveTextContent("50%");

    fireEvent.pointerLeave(svgOf("CPU"));
    expect(headerOf("CPU")).toHaveTextContent("CPU50%");
  });

  it("clears in every chart when the pointer leaves", () => {
    const { container } = panels();
    fireEvent.pointerMove(svgOf("CPU"), { clientX: 154, clientY: 50 });
    fireEvent.pointerLeave(svgOf("CPU"));

    expect(container.querySelectorAll("[data-cursor]")).toHaveLength(0);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps the new owner's cursor when the old panel's leave arrives late", () => {
    const { container } = panels();
    fireEvent.pointerMove(svgOf("CPU"), { clientX: 154, clientY: 50 });
    // The pointer is already over Disk, at another bucket...
    fireEvent.pointerMove(svgOf("Disk"), { clientX: 250, clientY: 50 });
    // ...when CPU's leave is delivered
    fireEvent.pointerLeave(svgOf("CPU"));

    expect(container.querySelectorAll("[data-cursor]")).toHaveLength(2);
    expect(
      within(screen.getByRole("region", { name: "Disk chart" })).getByRole(
        "status",
      ),
    ).toBeInTheDocument();
  });

  it("works on its own outside a section", () => {
    const { container } = render(
      <ChartPanel
        title="CPU"
        series={[line("busy", "var(--s1)", [10, 20, 30, 40, 50])]}
        window={window1h}
      />,
    );
    fireEvent.pointerMove(svgOf("CPU"), { clientX: 154, clientY: 50 });

    expect(container.querySelectorAll("[data-cursor]")).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent("busy 30");
  });
});

describe("event markers on a panel", () => {
  const events = [
    {
      at: from + 30 * MIN,
      severity: "warning" as const,
      label: "disk filling",
    },
    { at: from + 45 * MIN, severity: "critical" as const, label: "host down" },
    { at: from + 15 * MIN, severity: "info" as const, label: "unit restarted" },
    // Outside the window: dropped, not pinned to an edge
    { at: from + 90 * MIN, severity: "info" as const, label: "later" },
  ];

  function marked() {
    return render(
      <ChartPanel
        title="CPU"
        series={[line("busy", "var(--s1)", [10, 20, 30, 40, 50])]}
        window={window1h}
        events={events}
      />,
    );
  }

  // Left to right along the axis, the events being far enough apart that no
  // two share pixels.
  it("draws one marker per event in the window, its severity in its shape", () => {
    const { container } = marked();
    const marks = container.querySelectorAll("[data-marker]");
    expect([...marks].map((m) => m.getAttribute("data-marker"))).toEqual([
      "info",
      "warning",
      "critical",
    ]);
    expect(marks[0]!.querySelector("rect")).not.toBeNull();
    expect(marks[1]!.querySelector("path")).not.toBeNull();
    expect(marks[2]!.querySelector("circle")).not.toBeNull();
  });
});
