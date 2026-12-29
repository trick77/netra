import { describe, expect, it } from "vitest";
import { derived, peak } from "./scale";

const line = (
  values: (number | null)[],
  band?: (number | null)[],
): Parameters<typeof peak>[0][number] => ({
  name: "a",
  color: "var(--s1)",
  values,
  band,
});

describe("peak", () => {
  it("takes the largest value of independent lines", () => {
    expect(peak([line([10, null, 30]), line([5, 5, 5])])).toBe(30);
  });

  // A stack is as tall as the running TOTAL: scaled to its largest single
  // value it would be drawn out of the box.
  it("takes the running total of a stack, not its largest value", () => {
    expect(peak([line([10, 20, 30]), line([5, 5, 5])], true)).toBe(35);
  });

  it("skips a stack's bucket where a series has no reading", () => {
    expect(peak([line([10, 90]), line([5, null])], true)).toBe(15);
  });

  // Neither half of a mirrored stack is ever as tall as in plus out.
  it("takes the taller half of a mirrored stack", () => {
    const pairs = [line([10]), line([20]), line([30]), line([40])];
    expect(peak(pairs, true, true)).toBe(60);
  });

  // The line is the bucket's mean and the band its peak: a ceiling read off
  // the line alone draws the envelope out of the plot.
  it("takes the peak band where there is one", () => {
    expect(peak([line([1, 2], [10, 20])])).toBe(20);
    expect(peak([line([1], [10]), line([2], [20])], true)).toBe(30);
  });

  it("never answers zero, which the geometry would divide by", () => {
    expect(peak([])).toBe(1);
    expect(peak([line([0, 0])])).toBe(1);
  });
});

describe("derived", () => {
  it("scales to the series' own floor and ceiling", () => {
    expect(derived([line([44, 47]), line([45, 46])])).toEqual({
      min: 44,
      max: 47,
    });
  });

  it("keeps a series that never moved at its own value", () => {
    expect(derived([line([1200, 1200])])).toEqual({ min: 1200, max: 1200 });
  });

  it("says nothing for a series without readings", () => {
    expect(derived([line([null, null])])).toEqual({});
    expect(derived([line([])])).toEqual({});
  });
});
