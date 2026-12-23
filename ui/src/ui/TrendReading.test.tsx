import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { Figure, TrendReading } from "./TrendReading";
import {
  READING_CARD_HEIGHT,
  READING_SPARK_HEIGHT,
  READING_SPARK_MAX,
  READING_SPARK_MIN,
  READING_SPARK_WIDTH,
} from "./charts/size";

describe("TrendReading", () => {
  it("draws a cell's trend at the fixed reading size, with no label", () => {
    const sizes: [number, number][] = [];
    const { container } = render(
      <TrendReading
        label="CPU"
        figure={<Figure pct={40} />}
        under="of 8 cores"
        trend={(w, h) => {
          sizes.push([w, h]);
          return <svg data-trend />;
        }}
      />,
    );

    expect(sizes.at(-1)).toEqual([READING_SPARK_WIDTH, READING_SPARK_HEIGHT]);
    expect(container.querySelector(".treading.tr-cell")).toBeInTheDocument();
    // A cell has its column header; the label is for a card.
    expect(container.textContent).not.toContain("CPU");
    expect(container.textContent).toContain("of 8 cores");
  });

  it("names the quantity in a card and draws the trend at the card height", () => {
    const sizes: [number, number][] = [];
    const { container } = render(
      <TrendReading
        layout="card"
        label="Memory"
        figure={<Figure pct={30} />}
        trend={(w, h) => {
          sizes.push([w, h]);
          return null;
        }}
      />,
    );

    expect(container.querySelector(".treading-head .k")?.textContent).toBe(
      "Memory",
    );
    expect(sizes.at(-1)?.[1]).toBe(READING_CARD_HEIGHT);
  });

  it("never draws a fluid trend narrower than its floor", () => {
    const widths: number[] = [];
    render(
      <TrendReading
        fluid
        figure={null}
        trend={(w) => {
          widths.push(w);
          return null;
        }}
      />,
    );

    expect(Math.min(...widths)).toBeGreaterThanOrEqual(READING_SPARK_MIN);
  });

  it("never draws a fluid trend longer than the cap, however wide its column", () => {
    const widths: number[] = [];
    const spy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 900, height: 30 } as DOMRect);
    try {
      const { container } = render(
        <TrendReading
          fluid
          figure={null}
          trend={(w) => {
            widths.push(w);
            return null;
          }}
        />,
      );
      expect(
        (container.firstElementChild as HTMLElement).style.gridTemplateColumns,
      ).toBe(`auto minmax(${READING_SPARK_MIN}px, ${READING_SPARK_MAX}px) 1fr`);
    } finally {
      spy.mockRestore();
    }
    expect(Math.max(...widths)).toBeLessThanOrEqual(READING_SPARK_MAX);
  });

  // A fluid trend starts where the figure ends, so the figure sits in a
  // floored slot -- present even when there is no figure, or a silent
  // host's trend would start left of every other row's.
  it("holds a fluid figure's slot, with or without a figure", () => {
    const { container, rerender } = render(
      <TrendReading fluid figure={<Figure pct={6} />} trend={() => null} />,
    );
    expect(container.querySelector(".treading-slot .fig")).not.toBeNull();

    rerender(<TrendReading fluid figure={null} trend={() => null} />);
    expect(container.querySelector(".treading-slot")).not.toBeNull();

    rerender(<TrendReading figure={<Figure pct={6} />} trend={() => null} />);
    expect(container.querySelector(".treading-slot")).toBeNull();
  });

  it("prints nothing for a reading it does not have", () => {
    const { container } = render(
      <TrendReading figure={null} trend={() => null} />,
    );
    expect(container.textContent).toBe("");
  });
});

describe("Figure", () => {
  // Never a severity of its own making: 96% of a CPU is not an alarm until
  // the hub says so.
  it("rounds, and carries only the severity it is given", () => {
    const { container, rerender } = render(<Figure pct={95.6} />);
    expect(container.textContent).toBe("96%");
    expect(container.querySelector(".fig")?.className).toBe("fig st-ok");

    rerender(<Figure pct={71} severity="critical" />);
    expect(container.querySelector(".fig")?.className).toBe("fig st-crit");
  });

  it("names itself for a screen reader when given a label", () => {
    const { getByLabelText } = render(<Figure pct={40.2} label="CPU now" />);
    expect(getByLabelText("CPU now 40 %")).toBeInTheDocument();
  });
});
