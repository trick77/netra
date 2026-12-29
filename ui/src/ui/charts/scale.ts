// How a chart decides the box it is drawn in.
//
// Its own module because a small chart and the figure it expands into must
// answer that identically: scaled differently, they are two pictures of the
// same data.
import type { OverlaySeries } from "./Overlay";
import { extent } from "./geometry";

// `stacked` is not a detail this can ignore: a stack's height at an index is
// the SUM over the series there, so the largest single value understates it
// and the top of the stack would be drawn outside the box. Callers here all
// pass an explicit max today, but a derived ceiling that answers the wrong
// question is a trap rather than a fallback.
export function peak(
  series: readonly OverlaySeries[],
  stacked = false,
  mirrored = false,
): number {
  let max = 0;
  if (stacked && mirrored) {
    // Two stacks about a midline, each accumulating every OTHER series.
    // Summing all of them would answer in-plus-out, and neither half is ever
    // that tall -- the chart would be drawn against a ceiling nothing on it
    // reaches.
    return Math.max(
      peak(
        series.filter((_, i) => i % 2 === 0),
        true,
      ),
      peak(
        series.filter((_, i) => i % 2 === 1),
        true,
      ),
    );
  }
  if (stacked) {
    // The BAND where every layer has one, exactly as the unstacked branch
    // below takes it: the summed envelope is the outer edge MirrorStackMarks
    // draws, always taller than the stack inside it, so a ceiling read off
    // the means alone would put it outside the plot.
    const banded = series.every((s) => s.band && s.band.length > 0);
    const rowOf = (s: OverlaySeries) => (banded ? s.band! : s.values);
    const n = series.reduce(
      (longest, s) => Math.max(longest, rowOf(s).length),
      0,
    );
    for (let i = 0; i < n; i++) {
      // Skipping any index where a series is null, exactly as stackBands
      // does: a running total is undefined there rather than smaller.
      if (series.some((s) => rowOf(s)[i] == null)) continue;
      let sum = 0;
      for (const s of series) sum += rowOf(s)[i] as number;
      if (sum > max) max = sum;
    }
  } else {
    for (const s of series) {
      for (const v of s.values) if (v !== null && v > max) max = v;
      // The BAND too, not just the line. With the mean-plus-peak pair the
      // line is the bucket's mean and the band is its peak, so the band is
      // always the taller of the two: a ceiling taken from the line alone
      // draws the envelope outside the plot -- linePath() never clamps --
      // and the burst someone opened the chart to see is the one thing that
      // disappears off the top.
      for (const v of s.band ?? []) if (v !== null && v > max) max = v;
    }
  }
  // A zero ceiling would divide by zero in the geometry.
  return max || 1;
}

/**
 * The extent to draw a free-scaled chart against, or nothing when the series
 * has no readings to scale to.
 *
 * The test is whether anything was REPORTED, not whether the extent has
 * width. A flat series is a real reading -- a fan pinned at one speed, a rail
 * that never moved -- and its degenerate span is what the sparkline is already
 * drawn from: scaleY() centres a min === max series in the box rather than
 * dividing by zero. Rejecting it here would drop the expanded figure back to
 * a zero floor and draw the same fan at the top of a 0-1200 box.
 *
 * An EMPTY series is the other case. extent() answers {min: 0, max: 0} for
 * it, and passing that 0 through would defeat peak()'s `max || 1` guard,
 * because `0 ?? x` is 0 and peak() is only asked for an absent max.
 */
export function derived(series: readonly OverlaySeries[]): {
  min?: number;
  max?: number;
} {
  const values = series.flatMap((s) => s.values);
  return values.some((v) => v !== null) ? extent(values) : {};
}
