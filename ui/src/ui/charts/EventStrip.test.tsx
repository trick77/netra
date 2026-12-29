import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChartCursorProvider, type TimedEvent } from "./cursor";
import { ChartPanel, type Band } from "./ChartPanel";
import { closeOnPress } from "./Expandable";
import { worstEvent } from "./EventStrip";

const MIN = 60_000;
const from = Date.parse("2026-08-10T00:00:00Z");
/** An hour's window, `shift` minutes on: what a poll or a while later answers. */
const hour = (shift = 0, minutes = 60) => ({
  from: new Date(from + shift * MIN).toISOString(),
  to: new Date(from + (shift + minutes) * MIN).toISOString(),
});
const event = (
  minute: number,
  severity: TimedEvent["severity"],
  label: string,
): TimedEvent => ({ at: from + minute * MIN, severity, label });

const LONG = `oom-kill:${"x".repeat(300)}`;
const cluster = [
  event(31, "info", "unit restarted"),
  event(30, "critical", LONG),
  event(29, "info", "package upgraded"),
];

// jsdom does no layout. Every element gets a 260x112 box at the origin, so
// the plot runs from about x 34 to 258 and a bucket of 61 is 3.7px.
let rect: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 260,
    bottom: 112,
    width: 260,
    height: 112,
    toJSON: () => ({}),
  } as DOMRect);
});
afterEach(() => rect.mockRestore());

const series: Band[] = [
  {
    name: "busy",
    color: "var(--s1)",
    values: Array.from({ length: 61 }, () => 100),
  },
];

function Panel({
  title = "CPU",
  events = cluster,
  window = hour(),
}: {
  title?: string;
  events?: readonly TimedEvent[];
  window?: { from: string; to: string };
}) {
  return (
    <ChartPanel title={title} series={series} window={window} events={events} />
  );
}

const panel = (title = "CPU") =>
  screen.getByRole("region", { name: `${title} chart` });
const plot = (title = "CPU") =>
  panel(title).querySelector<SVGElement>("svg.spark")!;
const strip = (title = "CPU") =>
  panel(title).querySelector<HTMLElement>(".evstrip")!;
const rows = (title = "CPU") => within(panel(title)).queryAllByRole("listitem");

const MIDDLE = { clientX: 146, clientY: 50 };
/** Ten minutes in: no event of the cluster is within two of it. */
const EMPTY = { clientX: 72, clientY: 50 };

describe("the events' strip under a lead chart", () => {
  it("names the worst event at the pointer and counts the others", () => {
    render(<Panel />);
    expect(strip()).toHaveTextContent(/^Point at a marker/);

    fireEvent.pointerMove(plot(), MIDDLE);
    expect(strip()).toHaveTextContent(LONG);
    expect(within(strip()).getByRole("img")).toHaveAccessibleName("critical");
    expect(strip()).toHaveTextContent("2 more at this point");

    fireEvent.pointerMove(plot(), EMPTY);
    expect(strip()).toHaveTextContent(/^Point at a marker/);
  });

  it("answers to a pointer on a marker's glyph, above the plot's edge", () => {
    render(<Panel />);
    fireEvent.pointerMove(plot(), { ...MIDDLE, clientY: 1 });
    expect(strip()).toHaveTextContent(LONG);
  });

  it("names the worst event, of two equally bad the nearer", () => {
    const at = from + 30 * MIN;
    const info = event(30, "info", "info");
    const far = event(27, "critical", "far");
    const near = event(31, "critical", "near");
    expect(worstEvent([info, far, near], at)).toBe(near);
    expect(worstEvent([near, far, info], at)).toBe(near);
    expect(worstEvent([], at)).toBeNull();
  });

  // Six minutes are one marker here, though two buckets are only two.
  it("says and pins what the marker's glyph and count promise", () => {
    const events = [
      event(28, "info", "first"),
      event(29, "info", "second"),
      event(33, "critical", "worst"),
      // A marker of its own, two buckets from the last of the one before
      event(35, "info", "next"),
    ];
    render(<Panel events={events} />);
    const marks = [...plot().querySelectorAll("[data-marker]")];
    expect(marks.map((m) => m.getAttribute("data-count"))).toEqual(["3", "1"]);
    const on = (mark: Element) => ({
      clientX: Number(mark.querySelector("line")!.getAttribute("x1")),
      clientY: 1,
    });

    fireEvent.pointerMove(plot(), on(marks[0]!));
    expect(within(strip()).getByRole("img")).toHaveAccessibleName("critical");
    expect(strip()).toHaveTextContent("worst");
    expect(strip()).toHaveTextContent("2 more at this point");

    fireEvent.click(plot(), on(marks[0]!));
    expect(rows().map((r) => r.querySelector(".evtext")!.textContent)).toEqual([
      "worst",
      "second",
      "first",
    ]);
    fireEvent.click(plot(), on(marks[0]!));

    fireEvent.pointerMove(plot(), on(marks[1]!));
    expect(strip()).toHaveTextContent("next");
    expect(strip()).not.toHaveTextContent("more at this point");
    fireEvent.click(plot(), on(marks[1]!));
    expect(rows()).toHaveLength(1);
  });

  it("fills in the hovered panel only", () => {
    render(
      <ChartCursorProvider>
        <Panel />
        <Panel title="Load" />
      </ChartCursorProvider>,
    );
    fireEvent.pointerMove(plot(), MIDDLE);
    expect(strip()).toHaveTextContent(LONG);
    expect(strip("Load")).toHaveTextContent(/^Point at a marker/);
  });

  it("keeps its place without events, and has none in a panel not given any", () => {
    const { unmount } = render(<Panel events={[]} />);
    expect(strip()).toHaveTextContent("No events to show");
    unmount();

    render(<ChartPanel title="CPU" series={series} window={hour()} />);
    expect(strip()).toBeNull();
  });
});

describe("pinning the events near a press", () => {
  it("lists them all in full, newest first, and marks the moment", () => {
    render(<Panel />);
    fireEvent.click(plot(), MIDDLE);

    expect(rows().map((r) => r.querySelector(".evtext")!.textContent)).toEqual([
      "unit restarted",
      LONG,
      "package upgraded",
    ]);
    expect(strip()).toHaveTextContent("3 events near");
    expect(plot().querySelector("[data-pinned]")).not.toBeNull();

    // The pointer going elsewhere changes nothing in the list
    fireEvent.pointerMove(plot(), EMPTY);
    expect(rows()).toHaveLength(3);
  });

  it("lets go on a second press anywhere on the plot", () => {
    render(<Panel />);
    fireEvent.click(plot(), MIDDLE);
    expect(rows()).toHaveLength(3);
    fireEvent.click(plot(), EMPTY);
    expect(rows()).toHaveLength(0);
    expect(plot().querySelector("[data-pinned]")).toBeNull();
  });

  it("lets go on Escape after a press, and on close", async () => {
    const user = userEvent.setup();
    render(<Panel />);
    const press = () =>
      user.pointer({ keys: "[MouseLeft]", target: plot(), coords: MIDDLE });

    await press();
    expect(rows()).toHaveLength(3);
    await user.keyboard("{Escape}");
    expect(rows()).toHaveLength(0);

    await press();
    await user.tab();
    expect(screen.getByRole("button", { name: "close" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(rows()).toHaveLength(0);
    // The button is gone; the reader is still in the panel
    expect(panel()).toHaveFocus();
  });

  it("does nothing with no event near", () => {
    render(<Panel />);
    fireEvent.click(plot(), EMPTY);
    expect(rows()).toHaveLength(0);
    // The same press, over the events, does
    fireEvent.click(plot(), MIDDLE);
    expect(rows()).toHaveLength(3);
  });

  it("holds one list per panel", () => {
    render(
      <ChartCursorProvider>
        <Panel />
        <Panel title="Load" />
      </ChartCursorProvider>,
    );
    fireEvent.click(plot(), MIDDLE);
    fireEvent.click(plot("Load"), MIDDLE);
    expect(rows()).toHaveLength(3);
    fireEvent.click(plot("Load"), MIDDLE);
    expect(rows()).toHaveLength(3);
    expect(rows("Load")).toHaveLength(0);
  });

  it("follows the current answer, and lapses with its last event", () => {
    const { rerender } = render(<Panel />);
    fireEvent.click(plot(), MIDDLE);

    // A poll a minute on, one event fewer
    rerender(<Panel window={hour(1)} events={cluster.slice(0, 2)} />);
    expect(rows()).toHaveLength(2);

    rerender(<Panel window={hour(2)} events={[event(5, "info", "other")]} />);
    expect(rows()).toHaveLength(0);

    // Gone for good, not hidden until the events return
    rerender(<Panel window={hour(2)} />);
    expect(rows()).toHaveLength(0);
  });

  it("lapses when its moment leaves the window", () => {
    const { rerender } = render(<Panel />);
    fireEvent.click(plot(), MIDDLE);
    rerender(<Panel window={hour(29)} />);
    expect(rows()).toHaveLength(3);
    rerender(<Panel window={hour(31)} />);
    expect(rows()).toHaveLength(0);
  });

  it("lapses with the range, and stays gone when the old one returns", () => {
    const { rerender } = render(<Panel />);
    fireEvent.click(plot(), MIDDLE);
    expect(rows()).toHaveLength(3);
    rerender(<Panel window={hour(-300, 360)} />);
    expect(rows()).toHaveLength(0);
    rerender(<Panel />);
    expect(rows()).toHaveLength(0);
  });

  it("keeps a press it answered from the area the panel stands in", () => {
    const close = vi.fn();
    render(
      <div {...closeOnPress(close)}>
        <Panel />
      </div>,
    );
    fireEvent.click(plot(), MIDDLE);
    fireEvent.click(plot(), MIDDLE);
    expect(close).not.toHaveBeenCalled();
    // One that found no event is the area's
    fireEvent.click(plot(), EMPTY);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
