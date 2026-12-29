// A container list's CPU or Memory sparkline, which expands under its row.
//
// One component for both lists deliberately: the fleet's container overview
// and the host page's Containers tab are the same row (spec 4.5), and a
// chart that opened differently depending on which list it was clicked in
// would be two different answers to one question.
import { Expandable } from "../../ui/charts/Expandable";
import { Sparkline } from "../../ui/charts/Sparkline";
import { bytes, percent } from "../../lib/format";
import { rangeLabel, type Range } from "../../lib/range";
import type { ContainerRow } from "./columns";

export type ContainerMetric = "cpu" | "mem";

const SPEC: Record<
  ContainerMetric,
  { title: string; color: string; fmt: (n: number | null) => string }
> = {
  cpu: { title: "CPU", color: "var(--s1)", fmt: (n) => percent(n) },
  // --cmem-1, not --s2: the panel above this list stacks these same
  // containers, and memory in netra is amber everywhere it is drawn -- the
  // host memory stack, and a fleet row's memory silhouette. --s2 is series 2,
  // not a memory colour. See the --cmem-* block in index.css.
  mem: { title: "Memory", color: "var(--cmem-1)", fmt: bytes },
};

export interface ContainerChartProps {
  /** The row this cell is in, for the name the chart is announced by. */
  row: ContainerRow;
  metric: ContainerMetric;
  values: (number | null)[];
  /** The list's shared ceiling, so the column can be read down. The expanded
   * figure keeps it: a chart that rescaled itself on opening would redraw
   * the shape the reader clicked. */
  max: number;
  range: Range;
  /** The window the list was answered for, for the expanded figure's time
   * axis. Absent, no time axis is drawn rather than a guessed one. */
  window?: { from: string; to: string } | null;
  /**
   * The cell's hue, for the sparkline and the figure it expands into: the
   * figure is the same picture, larger.
   *
   * Unset keeps the metric's own colour. A LIST passes trendColor(), so the
   * silhouette and the reading beside it are one -- see trendColor in
   * ui/Meter.
   */
  color?: string;
  /** The trend's size, from the TrendReading it is drawn in. */
  width?: number;
  height?: number;
}

export function ContainerChart({
  row,
  metric,
  values,
  max,
  range,
  window: answered = null,
  color,
  width,
  height,
}: ContainerChartProps) {
  const spec = SPEC[metric];
  const ink = color ?? spec.color;
  // What a reader calls it, for the accessible name: twenty rows of
  // "Expand CPU" name twenty different charts identically. The key is the
  // fallback for the same reason the name cell falls back to it.
  const name = row.name ?? row.container_key;

  return (
    <Expandable
      title={`${spec.title} · ${name}`}
      // The metric's own title, verbatim: lowercasing it turned CPU into
      // "cpu", which a screen reader may attempt as a word rather than
      // spelling out. Every metric-named chart in the app reads the same way.
      label={`Expand ${spec.title} for ${name}`}
      className="inline"
      series={[{ name: spec.title, color: ink, values }]}
      min={0}
      max={max}
      // The Sparkline below fills its area, and the figure draws the same
      // mark.
      filled
      fmt={spec.fmt}
      window={answered}
    >
      <Sparkline
        values={values}
        min={0}
        max={max}
        color={ink}
        width={width}
        height={height}
        label={`${spec.title} trend, ${rangeLabel(range)}`}
      />
    </Expandable>
  );
}
