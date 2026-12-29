import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { ChartFigure, summarise, type ChartFigureProps } from "./ChartFigure";
import type { ChartSeries } from "./Chart";

const series: ChartSeries[] = [
  { name: "in", color: "var(--in-1)", values: [10, 40, 20, 60] },
];

const answered = {
  from: "2026-08-28T00:00:00Z",
  to: "2026-08-29T00:00:00Z",
};

function draw(props: Partial<ChartFigureProps> = {}) {
  return render(
    <ChartFigure
      series={series}
      width={600}
      height={200}
      min={0}
      max={100}
      format={(v) => `${v}`}
      window={answered}
      label="traffic"
      {...props}
    />,
  ).container;
}

/** The value axis, top to bottom. */
const axisLabels = (c: HTMLElement) =>
  [...c.querySelectorAll('[data-axis-label="y"]')]
    .map((el) => ({ y: Number(el.getAttribute("y")), text: el.textContent }))
    .sort((a, b) => a.y - b.y)
    .map((t) => t.text);

const pairs: ChartSeries[] = [
  { name: "eth0 in", color: "var(--s2)", values: [10, 12] },
  { name: "eth0 out", color: "var(--s5)", values: [20, 22] },
  { name: "eth1 in", color: "var(--s2)", values: [30, 32] },
  { name: "eth1 out", color: "var(--s5)", values: [40, 42] },
];

describe("summarise", () => {
  // A host that reported nothing for an hour did not report an hour of
  // zeroes. Counting the gaps would drag every mean toward a number nobody
  // measured.
  it("skips gaps rather than counting them as zero", () => {
    expect(summarise([10, null, 20])).toEqual({
      latest: 20,
      min: 10,
      max: 20,
      mean: 15,
    });
  });

  // The LATEST bucket, trailing nulls included: a series that has gone
  // quiet reads as absent, not as its last known value.
  it("reports a trailing gap as absent rather than the last number", () => {
    expect(summarise([10, 20, null]).latest).toBeNull();
  });

  it("reports every statistic as absent for a series with no values", () => {
    expect(summarise([null, null])).toEqual({
      latest: null,
      min: null,
      max: null,
      mean: null,
    });
  });
});

describe("ChartFigure", () => {
  // A chart with invented times is worse than one with none.
  it("omits the time axis when the window is unknown", () => {
    expect(draw().querySelector(".xp-x")).not.toBeNull();
    expect(draw({ window: null }).querySelector(".xp-x")).toBeNull();
  });

  it("fills a line only when told to", () => {
    const filled = draw({ filled: true });
    expect(filled.querySelector("[data-area]")).not.toBeNull();
    // The stroke stays: the fill reads as the band, the edge is the value.
    expect(filled.querySelector("[data-line]")).not.toBeNull();
    expect(draw().querySelector("[data-area]")).toBeNull();
  });

  // Overlaid, eth0's pair would cover eth1's under a ceiling that is the
  // stack's.
  it("stacks a mirrored stack, and overlays a plain mirrored pair", () => {
    const stack = draw({ series: pairs, mirrored: true, stacked: true });
    expect(stack.querySelectorAll("[data-band][data-up]")).toHaveLength(2);
    expect(stack.querySelectorAll("[data-band][data-down]")).toHaveLength(2);
    expect(stack.querySelector("[data-mirror]")).toBeNull();

    const pair = draw({ series: pairs.slice(0, 2), mirrored: true });
    expect(pair.querySelectorAll("[data-mirror]")).toHaveLength(1);
    expect(pair.querySelector("[data-band]")).toBeNull();
  });

  describe("the value axis", () => {
    it("runs from the ceiling down to zero", () => {
      const labels = axisLabels(draw());
      expect(labels[0]).toBe("100");
      expect(labels.at(-1)).toBe("0");
    });

    // One axis over [-out, +in]: in peaks at 40 against out's 20, so there is
    // more ladder above zero than below, and both halves label magnitudes.
    it("puts a mirrored chart's zero where the data does", () => {
      const labels = axisLabels(
        draw({
          mirrored: true,
          series: [
            { name: "in", color: "var(--s2)", values: [10, 40] },
            { name: "out", color: "var(--s5)", values: [5, 20] },
          ],
        }),
      );
      const zeroAt = labels.indexOf("0");
      expect(zeroAt).toBeGreaterThan(labels.length - 1 - zeroAt);
      expect(labels.some((t) => t?.startsWith("-"))).toBe(false);
    });

    it("scales a mirrored chart to the peaks it is given", () => {
      const quiet = { series: pairs.slice(0, 2), mirrored: true };
      const top = (c: HTMLElement) => Number(axisLabels(c)[0]);
      const line = (c: HTMLElement) =>
        c.querySelector("[data-up]")!.getAttribute("d");
      const own = draw(quiet);
      const shared = draw({ ...quiet, mirrorPeak: { up: 1000, down: 1000 } });

      expect(top(own)).toBeLessThanOrEqual(12);
      expect(top(shared)).toBeGreaterThanOrEqual(500);
      expect(line(shared)).not.toBe(line(own));
    });

    it("is gone when the caller hides it", () => {
      expect(axisLabels(draw({ hideAxis: true }))).toEqual([]);
    });
  });

  // The column used to be mounted on hover and unmounted on leave, so every
  // statistic in the table shifted sideways the moment the pointer crossed
  // the chart and shifted back when it left. The reading moved under the eye
  // about to read it.
  describe("the at-cursor column", () => {
    it("is drawn with no pointer over the plot", () => {
      const c = draw();
      const heads = [...c.querySelectorAll("thead th")].map(
        (th) => th.textContent,
      );
      expect(heads).toEqual(["Series", "At –", "Latest", "Min", "Max", "Mean"]);
    });

    it("reads absent in every row until a bucket is hovered", () => {
      const c = draw();
      const cells = [...c.querySelectorAll("tbody td.cursor")];
      expect(cells).toHaveLength(series.length);
      for (const cell of cells) expect(cell.textContent).toBe("–");
    });

    it("holds the same column count as the hovered table", () => {
      // The point of the change: the table's shape does not depend on where
      // the pointer is.
      const c = draw();
      expect(c.querySelectorAll("thead th")).toHaveLength(6);
      expect(c.querySelectorAll("tbody tr:first-child > *")).toHaveLength(6);
    });
  });
});
