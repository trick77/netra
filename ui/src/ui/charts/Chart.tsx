// The one chart renderer. Every non-sparkline chart in the app is this
// component with different props, and every sparkline is this component with
// all of the furniture switched off.
//
// The distinction that matters here is that SIZE and FURNITURE are separate
// knobs, not one preset. A fleet cell is 150x45 with nothing on it; a panel
// is 260x112 with a compact axis; an expanded figure is full width with
// everything. Those are three sizes and three furniture sets, but they are
// not a single enum -- a lead panel is full width with a panel's axis, and a
// drive cell carries markers and no axis. So every piece of furniture below is
// an opt-in prop that defaults to absent, and a caller that asks for nothing
// gets exactly the mark it drew before.

import { memo, useId, useMemo, type MouseEvent } from "react";
import {
  areaPath,
  dotPath,
  extent,
  gapBridges,
  gapSpans,
  linePath,
  mirrorCeilings,
  mirrorPaths,
  mirrorPeaks,
  mirrorStackBands,
  solidSpans,
  stackBands,
} from "./geometry";
import {
  areaFillOpacity,
  AXIS_WIDTH,
  BAND_STROKE_WIDTH,
  BAND_Y_PAD,
  GAP_DASH,
  GAP_STROKE,
  GAP_WIDTH,
  mirrorEdge,
  REFERENCE_DASH,
  REFERENCE_STROKE,
  REFERENCE_WIDTH,
  ZERO_STROKE,
} from "./size";
import {
  contains,
  layout,
  plotHeight,
  plotWidth,
  xAt,
  yAt,
  type PlotRect,
} from "./plot";
import { AxisLabels, Grid, Spine } from "./Axis";
import type { Tick, TimeTick } from "./ticks";

export interface ChartSeries {
  name: string;
  /** A CSS variable string, e.g. "var(--s1)". Never a hex literal: colour
   * identity for a series is the caller's decision. */
  color: string;
  values: (number | null)[];
  /**
   * The bucket's PEAK, drawn as a pale envelope beneath the line.
   *
   * The rollups materialise avg and max per bucket and a chart has always
   * drawn one or the other. Drawing both is what lets a reader see the burst
   * and the typical level at once. Absent at the raw tier, where the sample
   * IS its own peak and there is no _max column to ask for.
   */
  band?: (number | null)[];
  /**
   * Fill weight for this band when it is drawn as a STACK, opaque when
   * absent.
   *
   * On the series rather than on the chart because it belongs to the
   * PALETTE, not to the size: lib/bands.ts sets it on the swept stacks it
   * builds (per-core CPU, Docker CPU, Docker Memory) and on nothing else, so
   * two charts of the same bands cannot come to disagree about how heavy the
   * mark is. A prop threaded through every component between could.
   *
   * Opaque is the default because the semantic stacks depend on it: the host
   * memory family has its contrast measured against --surface at full
   * opacity, with --mem-cached sitting on its documented 1.53:1 floor, and
   * fading that band puts it into the card. See SWEPT_FILL_OPACITY in
   * size.ts for what the swept stacks buy with it instead.
   *
   * Read only by the plain stack mark. The mirrored marks derive their own
   * weight from the plot's density through mirrorEdge(), which is why the
   * Docker Network panel needs nothing here to match its neighbours.
   */
  fill?: number;
}

export type ChartMark = "line" | "area" | "stack" | "mirror" | "mirrorStack";

/**
 * Something that happened at a moment on the chart's time axis: a dashed rule
 * through the plot and a glyph above it.
 *
 * Severity is carried by SHAPE as well as hue -- an outlined triangle, a
 * filled disc, a small square -- so a reader who cannot tell amber from red
 * still tells a warning from a failure.
 */
export interface ChartMarker {
  /** Where across the time axis, 0 at the oldest bucket and 1 at the newest. */
  fraction: number;
  severity: "critical" | "warning" | "info";
  label: string;
}

const MARKER_INK = {
  critical: "var(--st-crit)",
  warning: "var(--st-warn)",
  info: "var(--ink-3)",
} as const;

/**
 * The four-way choice every caller drawing "the same chart" has to make the
 * same way.
 *
 * Written out once because two components make it -- Overlay for the panel,
 * ChartFigure for the figure a small chart expands into. A mark that differs
 * between them is a different chart for the same reading.
 */
export function markFor(opts: {
  filled?: boolean;
  stacked?: boolean;
  mirrored?: boolean;
}): ChartMark {
  if (opts.mirrored) return opts.stacked ? "mirrorStack" : "mirror";
  if (opts.stacked) return "stack";
  return opts.filled ? "area" : "line";
}

export interface ChartProps {
  series: ChartSeries[];
  width: number;
  height: number;
  /** The ceiling the shape is scaled to. */
  max: number;
  /** The floor. Defaults to the data's own minimum, for a free-scaled chart. */
  min?: number;
  mark?: ChartMark;
  pad?: number;
  label?: string;
  /** Dim every series but this one, rather than hiding them. */
  highlight?: string;
  /** A value to mark with a dashed rule, e.g. a host's total memory. */
  reference?: number;

  // ---- furniture, all absent by default ----
  y?: readonly Tick[];
  x?: readonly TimeTick[];
  /** Formats a value tick. Without it, no value labels are drawn. */
  format?: (value: number) => string;
  grid?: boolean;
  spine?: boolean;
  labels?: boolean;
  /** The widest value label, so the left margin can be reserved for it. */
  widestYLabel?: string;
  /** The index the crosshair sits at, or null when nothing is hovered. */
  cursor?: number | null;
  /**
   * Reports the bucket under the pointer, and null when it leaves.
   *
   * Given this, the chart listens for pointer movement itself. It has to:
   * the mapping from a screen position to a bucket runs through the PLOT
   * rect, and the rect is computed in here from margins the caller does not
   * know. A caller doing its own arithmetic would be reading the axis
   * margins as data -- brushing a value label would move the crosshair.
   */
  onCursorChange?: (index: number | null) => void;
  /**
   * Stroke width for a stacked band's edge.
   *
   * A prop rather than a constant because the two existing stacks disagree
   * and always have: Overlay draws 1.25, StackedSparkline draws 1. That is
   * pre-existing drift, not a decision -- but unifying it here would change
   * every fleet row's CPU and memory cell, and sparklines are not changing
   * in this work. Surfaced as a prop so the disagreement is visible in the
   * callers instead of hidden in two copies of the same component.
   */
  bandStroke?: number;
  /**
   * Draw a dotted rule across every stretch with no reading instead of
   * leaving a hole: a line bridges at its own level (gapBridges), a mirrored
   * pair's zero line turns dotted (gapSpans). For the small trends only, and
   * only for the line, area and mirror marks: a panel's grid and axis
   * already carry a gap, and a dotted rule there would compete with the
   * dotted grid.
   */
  gapRule?: boolean;
  /** Events on the time axis. See ChartMarker. */
  markers?: readonly ChartMarker[];
  /** A moment to keep marked, 0-1 across the time axis like a marker's. */
  pinned?: number | null;
  /**
   * Reports the marker the pointer is at, null for none, on every move. Told
   * from in here for the reason onCursorChange is, and from the pointer
   * itself: a bucket can be wider than the way from one glyph to the next.
   */
  onMarkerChange?: (marker: MarkerGroup | null) => void;
  /** Reports a press on the plot and the marker it hit, found the same way.
   * A finger presses without having hovered. */
  onPress?: (
    marker: MarkerGroup | null,
    event: MouseEvent<SVGSVGElement>,
  ) => void;
  /** Whether a press where the pointer is now would do something. */
  pressable?: boolean;
  /**
   * The peaks a mirrored mark scales its halves to, instead of its own. For
   * charts drawn as rows on ONE scale -- an interface per row -- where each
   * deriving its own would draw a trickle the height of a saturated link.
   */
  mirrorPeak?: { up: number; down: number };
}

// The marks, memoised: a tab's shared cursor re-renders every panel on it
// each time the pointer crosses a bucket, and only the crosshair moved. The
// panels hand the same series array down while their data stands, so the
// path geometry -- stacks, mirrors, peak envelopes -- is rebuilt per answer,
// not per pointer move.
const MemoMirrorStackMarks = memo(MirrorStackMarks);
const MemoMirrorMarks = memo(MirrorMarks);
const MemoStackMarks = memo(StackMarks);
const MemoLineMarks = memo(LineMarks);

/**
 * Where the mark is drawn, and what furniture surrounds it.
 *
 * The rect is computed once and everything maps through it, so a gridline, a
 * label and the series they describe cannot disagree about where a value
 * sits however the image is scaled.
 */
export function Chart({
  series,
  width,
  height,
  max,
  min,
  mark = "line",
  pad = 2,
  label = "chart",
  highlight,
  reference,
  y,
  x,
  format,
  grid = false,
  spine = false,
  labels = false,
  widestYLabel,
  cursor = null,
  onCursorChange,
  bandStroke = BAND_STROKE_WIDTH,
  gapRule = false,
  markers = NO_MARKERS,
  pinned = null,
  onMarkerChange,
  onPress,
  pressable = false,
  mirrorPeak,
}: ChartProps) {
  // React's useId, not a counter: two charts on one page must not mint the
  // same clip-path id, and a module-level counter is not stable across a
  // server render and a hydration.
  const clipId = useId();

  const rect = labels
    ? layout(width, height, {
        yLabel: widestYLabel,
        xLabel: x && x.length > 0 ? "00:00" : undefined,
      })
    : layout(width, height);

  const w = plotWidth(rect);
  const h = plotHeight(rect);

  // Only without a named floor, and once per series rather than per render:
  // the crosshair re-renders this chart on every bucket it crosses.
  const autoMin = useMemo(
    () => (min === undefined ? extent(series.flatMap((s) => s.values)).min : 0),
    [series, min],
  );
  const floor = min ?? autoMin;

  const mirrorStacked = mark === "mirrorStack";
  const stacked = mark === "stack";

  /* The vertical inset a STACK spends, against `pad` for everything else.
   *
   * A stacked band is a filled region with a BAND_STROKE_WIDTH edge, so half
   * a stroke is the only headroom it can use. `pad` is two pixels because
   * that is what a LINE's stroke needs, and on a 45px fleet cell spending it
   * at both ends costs an eighth of the chart -- see stackBands' `yPad`.
   *
   * Everything that has to agree with the bands reads this: the marks, the
   * furniture below, and the reference rule, which on the memory cell is the
   * host's total RAM and has to land on the band edge that reaches it. */
  const markYPad = stacked ? BAND_Y_PAD : pad;

  const referenceY =
    reference === undefined || max <= floor
      ? null
      : h -
        markYPad -
        ((reference - floor) / (max - floor)) * (h - 2 * markYPad);

  // Both mirror marks share every piece of furniture that hangs off a
  // midline -- the zero rule, the crosshair's placement, the axis half-range
  // -- so `mirrored` stays the question "is there a midline", and the mark
  // dispatch below asks the narrower one.
  const mirrored = mark === "mirror" || mirrorStacked;
  /* The ceilings the mirrored marks are drawn against, and where zero falls
     between them as a fraction measured from the TOP -- the same numbers
     mirrorPaths and mirrorStackBands derive, so the axis furniture, the
     crosshair and the marks cannot disagree about where the line is. */
  const ownPeaks = useMemo(
    () =>
      mirrored && mirrorPeak === undefined
        ? mirrorPeaks(
            series.map((s) =>
              s.band && s.band.length > 0 ? s.band : s.values,
            ),
            mirrorStacked,
          )
        : undefined,
    [series, mirrored, mirrorPeak, mirrorStacked],
  );
  const mirrorScale = mirrored
    ? mirrorCeilings(
        ...(({ up, down }) => [up, down] as const)(mirrorPeak ?? ownPeaks!),
      )
    : { up: 0, down: 0, zero: 0.5 };

  // Where the DATA actually lives. geometry.ts insets every mark by `pad`
  // inside the box it is given (scaleX/scaleY map into [pad, w-pad]), so
  // furniture mapped across the full rect names heights the series was never
  // drawn at -- on a 112px panel the top gridline sat about two units above
  // its own value, and the crosshair rule never quite touched the point it
  // marked. The marks keep their coordinates; the axis moves onto them.
  const axisRect = {
    left: rect.left + pad,
    right: rect.right - pad,
    top: rect.top + pad,
    bottom: rect.bottom - pad,
  };
  // Grouped once per marker set and width, not on every cursor move: a lead
  // chart carries up to 500 events and re-renders with the shared cursor.
  const markWidth = axisRect.right - axisRect.left;
  const groups = useMemo(
    () => groupMarkers(markers, markWidth),
    [markers, markWidth],
  );

  // With no furniture the plot IS the image, and then the wrapper group and
  // the clip path are pure noise: nothing can overflow into margins that do
  // not exist. Omitting them keeps a sparkline's markup exactly what it was
  // before it moved onto this renderer, which is the guarantee that lets
  // every fleet cell migrate without being re-reviewed by eye.
  const inset =
    rect.left !== 0 ||
    rect.top !== 0 ||
    rect.right !== width ||
    rect.bottom !== height;

  const count = longest(series);

  // Screen position -> 0-1 across the plot rect. Outside it -- over the
  // axis margins -- counts as not hovering, so brushing a label does not
  // leave a rule behind. The marker glyphs straddle the plot's top edge, so
  // with markers the plot reaches up over them. Undefined where there is
  // nothing to map: an image not laid out yet, or no buckets.
  const hitRect = markers.length > 0 ? { ...axisRect, top: 0 } : axisRect;
  const fractionUnder = (
    e: MouseEvent<SVGSVGElement>,
  ): number | null | undefined => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width === 0 || box.height === 0 || count <= 0) return undefined;
    const vx = ((e.clientX - box.left) / box.width) * width;
    const vy = ((e.clientY - box.top) / box.height) * height;
    if (!contains(hitRect, vx, vy)) return null;
    const span = plotWidth(axisRect);
    return span === 0 ? 0 : (vx - axisRect.left) / span;
  };
  // Two buckets either side, and never less than a group is wide: a finger
  // needs that much, and so does a crosshair resting on a group's last event.
  const markerReach = Math.max(
    markWidth > 0 ? MARKER_GAP_PX / markWidth : 0,
    count > 1 ? 2 / (count - 1) : 0,
  );
  const report = (e: MouseEvent<SVGSVGElement>) => {
    const fraction = fractionUnder(e);
    if (fraction === undefined) return;
    const next = fraction === null ? null : Math.round(fraction * (count - 1));
    if (next !== cursor) onCursorChange?.(next);
    onMarkerChange?.(
      fraction === null ? null : markerAt(groups, fraction, markerReach),
    );
  };
  const press = (e: MouseEvent<SVGSVGElement>) => {
    const fraction = fractionUnder(e);
    if (fraction !== undefined && fraction !== null)
      onPress?.(markerAt(groups, fraction, markerReach), e);
  };

  /* The rect the FURNITURE hangs on.
   *
   * axisRect for every other mark, because scaleY insets a mark by `pad` and
   * furniture mapped across the full rect names heights the series was never
   * drawn at. A mirrored mark is the exception: it spends the whole height
   * deliberately -- a bar has no stroke to clip at the box edge, so
   * mirrorPaths and mirrorStackBands measure their halves over `h` rather
   * than `h - 2 * pad`. Mapped through the inset rect the whole ladder was
   * compressed against marks that were not: the "0" row sat over a pixel off
   * the midline it names, and the top label about `pad` below the peak it
   * names.
   *
   * Vertically only. mirrorStackBands still places its columns through
   * scaleX, which IS inset by `pad`, so the time axis stays where it was. */
  const furnitureRect = mirrored
    ? { ...axisRect, top: rect.top, bottom: rect.bottom }
    : stacked
      ? {
          ...axisRect,
          top: rect.top + markYPad,
          bottom: rect.bottom - markYPad,
        }
      : axisRect;

  return (
    <svg
      className={pressable ? "spark pressable" : "spark"}
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      role="img"
      aria-label={label}
      onPointerMove={onCursorChange ? report : undefined}
      onPointerLeave={
        onCursorChange
          ? () => cursor !== null && onCursorChange(null)
          : undefined
      }
      onClick={onPress ? press : undefined}
    >
      {grid && <Grid rect={furnitureRect} y={y} x={x} />}

      {/* The series are clipped to the plot rect so an overflowing value
          cannot paint over the axis labels. This is NOT clamping, which
          mirrorPaths deliberately refuses to do: the value still visibly
          escapes the box, it just cannot reach the margins. */}
      {/* In the MARK GROUP's coordinates, not the image's. A userSpaceOnUse
          clip path is resolved in the user space established by the element
          that references it -- which includes that element's own transform --
          and MarkGroup translates by (rect.left, rect.top). Giving the rect
          image coordinates offset the clip window by the margins a second
          time: on a 260x112 panel the clip landed at x >= 92 while the plot
          starts at 48, so the oldest fifth of every axis-bearing chart was
          drawn and then hidden. */}
      {inset && (
        <clipPath id={clipId}>
          <rect x={0} y={0} width={w} height={h} />
        </clipPath>
      )}

      <MarkGroup inset={inset} clipId={clipId} rect={rect}>
        {mirrorStacked && (
          <MemoMirrorStackMarks {...{ series, w, h, max, pad, highlight }} />
        )}
        {mirrored && !mirrorStacked && (
          <MemoMirrorMarks
            {...{ series, w, h, max, pad, gapRule, mirrorPeak }}
          />
        )}
        {!mirrored && stacked && (
          <MemoStackMarks
            {...{ series, w, h, max, pad, highlight, bandStroke }}
          />
        )}
        {!mirrored && !stacked && (
          <MemoLineMarks
            {...{ series, w, h, max, pad, highlight, floor, gapRule }}
            filled={mark === "area"}
          />
        )}

        {/* Over the marks, not under them.
            A threshold is not furniture: the grid says where the values are,
            this says which value MATTERS -- a memory limit, a disk ceiling --
            and it is only worth drawing where the series has reached it,
            which is exactly where an opaque band would bury it. It stays
            inside the clip so it cannot paint over the axis labels, and it
            keeps its dashes so it never reads as data. */}
        {referenceY !== null && (
          <line
            data-reference
            x1={0}
            x2={w}
            y1={referenceY}
            y2={referenceY}
            stroke={REFERENCE_STROKE}
            strokeWidth={REFERENCE_WIDTH}
            strokeDasharray={REFERENCE_DASH}
          />
        )}
      </MarkGroup>

      {spine && <Spine rect={furnitureRect} y={y} x={x} />}
      {/* No separate zero rule on a mirrored chart. The mark draws its own
          midline (MirrorMarks and MirrorStackMarks, both in ZERO_STROKE),
          and a second rule in the same ink is not a stronger line -- it is a
          smeared one. The two derive their height differently: the mark
          snaps zero to a whole pixel and offsets by half a stroke so it
          fills exactly one row, while a rule placed at the raw fraction
          lands between rows. Measured on a 400x140 mirrored panel they sat
          at 117.5 and 116.667, which drew the zero line about two pixels
          thick and antialiased across three rows.

          It read as one line while the mark's own was the quiet --border and
          this rule was the dark one. Now that both are --axis only one of
          them can be drawn, and the mark's is the one placed where the data
          is actually measured from. ZeroRule stays in Axis.tsx: it is the
          zero line for a chart whose marks do not draw their own. */}
      {labels && (
        <AxisLabels rect={furnitureRect} y={y} x={x} format={format} />
      )}

      {groups.map((m, i) => (
        <Marker key={i} marker={m} rect={axisRect} plot={rect} />
      ))}

      {pinned !== null && (
        <line
          data-pinned
          x1={xAt(axisRect, pinned)}
          x2={xAt(axisRect, pinned)}
          y1={axisRect.top}
          y2={axisRect.bottom}
          stroke="var(--accent)"
          strokeWidth={1.5}
        />
      )}

      {cursor !== null && (
        <Crosshair
          rect={axisRect}
          /* The mark rect, for the mirrored branch only: a mirror places its
             zero line and measures its bars over the full height, so a dot
             positioned in the inset rect floats off the band it marks. */
          plot={rect}
          mirror={mirrorScale}
          index={cursor}
          count={count}
          series={series}
          max={max}
          min={floor}
          mirrored={mirrored}
          stacked={stacked}
          mirrorStacked={mirrorStacked}
        />
      )}
    </svg>
  );
}

/**
 * Wraps the marks only when there is something to wrap them for. An identity
 * translate is not free: it is one more node, and it reads in a diff as
 * though the mark had moved.
 */
function MarkGroup({
  inset,
  clipId,
  rect,
  children,
}: {
  inset: boolean;
  clipId: string;
  rect: PlotRect;
  children: React.ReactNode;
}) {
  if (!inset) return <>{children}</>;
  return (
    <g
      clipPath={`url(#${clipId})`}
      transform={`translate(${rect.left},${rect.top})`}
    >
      {children}
    </g>
  );
}

/**
 * The stack's height through series `upto` at `index`, or null at a hole.
 *
 * `step` is 2 for a mirrored stack, where a half is every OTHER series: band
 * 4 sits on top of bands 0 and 2 alone, and summing 0..4 would place its dot
 * above the outbound bytes it never stacked on.
 */
function runningTotal(
  series: readonly ChartSeries[],
  index: number,
  upto: number,
  step = 1,
): number | null {
  let sum = 0;
  for (let k = upto % step; k <= upto; k += step) {
    const v = series[k]?.values[index];
    if (v === null || v === undefined) return null;
    sum += v;
  }
  return sum;
}

/**
 * The two ceilings a mirrored PAIR is drawn against -- the peak envelope
 * where the tier carries one, the mean otherwise.
 *
 * The same rule mirrorPeaks() applies to a whole chart, for the one-pair
 * case. Exists so the marks, the midline and the tick ladder derive their
 * scale from one place; they disagreed about where zero was when they did
 * not.
 */
function mirrorHalves(
  up: ChartSeries,
  down: ChartSeries | undefined,
): { up: number; down: number } {
  const peak = (s: ChartSeries | undefined): number => {
    if (s === undefined) return 0;
    const vals = s.band && s.band.length > 0 ? s.band : s.values;
    let m = 0;
    for (const v of vals) if (v !== null && v > m) m = v;
    return m;
  };
  return { up: peak(up), down: peak(down) };
}

function longest(series: readonly ChartSeries[]): number {
  return series.reduce((n, s) => Math.max(n, s.values.length), 0);
}

/**
 * Mirrored pairs about a midline: series arrive in twos, (0,1) being one
 * interface's in and out. Traffic has a direction, and drawing both as lines
 * climbing one axis makes a reader compare shapes to answer "which way".
 */
function MirrorMarks({
  series,
  w,
  h,
  max,
  pad,
  gapRule = false,
  mirrorPeak,
}: {
  series: ChartSeries[];
  w: number;
  h: number;
  max: number;
  pad: number;
  gapRule?: boolean;
  mirrorPeak?: { up: number; down: number };
}) {
  return (
    <>
      {Array.from({ length: Math.ceil(series.length / 2) }, (_, p) => {
        const up = series[p * 2];
        const down = series[p * 2 + 1];
        if (up === undefined) return null;
        // Whether this chart has room for an edge at all. Derived from the
        // plot, not from the call site: the same component draws a 175px
        // fleet cell at more than one point per pixel and a 1000px figure at
        // three and a half, and only one of those can carry a 1.25px outline
        // without the outline becoming the mark. See mirrorEdge().
        //
        // There is no per-caller override of this. The fleet cell carried one
        // for a while -- a line with a light fill, so the mirror would read as
        // one of a row of silhouettes -- and it made the traffic cell a
        // translucent wash where every reference draws a filled area. A
        // mirrored pair is a MASS at every density it is drawn at; how heavy
        // that mass is, is a property of the plot and is answered here.
        const edge = mirrorEdge(w, longest([up, ...(down ? [down] : [])]), pad);
        // Both calls on ONE pair of ceilings, derived from the peak where
        // there is one. The envelope and the mean inside it are handed
        // different values, so left to derive their own they would place
        // their zero lines at different heights and the envelope would
        // neither contain the mean nor share its midline.
        //
        // This used to be a guard that simply turned the derived scale off
        // for a banded pair, on the reasoning that such a chart always
        // carries a tick ladder and the ladder turned it off anyway. The
        // ladder no longer does -- it is built from these same ceilings now
        // -- so the guard would have left the marks centred while the axis
        // furniture sat where the data puts zero, and ruled a line through
        // the chart.
        const ceiling = mirrorPeak ?? mirrorHalves(up, down);
        const paths = mirrorPaths(
          up.values,
          down?.values ?? [],
          w,
          h,
          max,
          pad,
          ceiling,
        );
        // The envelope, when the tier carries a peak column. Drawn first so
        // the mean sits over it, and with no stroke -- it is a region, not a
        // reading, and an edge on it would compete with the line that is.
        const bands =
          up.band || down?.band
            ? mirrorPaths(
                up.band ?? [],
                down?.band ?? [],
                w,
                h,
                max,
                pad,
                ceiling,
              )
            : null;
        return (
          <g key={up.name} data-series={up.name} data-mirror>
            {bands && (
              <>
                {bands.up !== "" && (
                  <path
                    data-band-up
                    d={bands.up}
                    fill={up.color}
                    fillOpacity={0.18}
                    stroke="none"
                  />
                )}
                {down !== undefined && bands.down !== "" && (
                  <path
                    data-band-down
                    d={bands.down}
                    fill={down.color}
                    fillOpacity={0.18}
                    stroke="none"
                  />
                )}
              </>
            )}
            {/* Behind the series and OVER the envelope, half a row down
                from `mid` -- the order MirrorStackMarks draws in.

                Behind the series, because it is the axis the data is measured
                from and not an annotation over it: drawn last it ran a grey
                rule straight through the band, striking it out. rrdtool draws
                its grid first and fills the AREA on top for the same reason.

                Over the ENVELOPE, because the envelope is a 0.18 fill and
                under it the zero line was washed out across the envelope's
                whole span -- so the same host's mirrored pair and stacked
                Traffic panel drew zero two different ways. It stopped being
                invisible when ZeroRule stopped redrawing zero over the whole
                group.

                Half a row down, because a 1px stroke is centred on its
                coordinate: at an integer y it covers half the row above and
                half the row below, rendering as a two-row smear that the
                marks stand off rather than on. Offset, it fills exactly the
                row the down half begins in.

                With gapRule the zero line is solid only where the pair has a
                reading and dotted where neither half does: a solid zero
                across a silent stretch reads as "0 B/s", which is a reading
                nobody took. */}
            <MidRule
              y={paths.mid + AXIS_WIDTH / 2}
              w={w}
              gaps={
                gapRule
                  ? gapSpans(
                      // The envelope counts as a reading: zero stays solid
                      // under anything drawn above or below it.
                      [up, ...(down ? [down] : [])].flatMap((s) => [
                        s.values,
                        s.band ?? [],
                      ]),
                      w,
                      pad,
                      // mirrorPaths draws a lone reading as a column this
                      // wide; the rule must stop at its edge.
                      w /
                        Math.max(1, longest([up, ...(down ? [down] : [])])) /
                        2,
                    )
                  : []
              }
            />
            {paths.up !== "" && (
              <path
                data-up
                d={paths.up}
                fill={up.color}
                fillOpacity={edge.fillOpacity}
                stroke={edge.strokeWidth === 0 ? "none" : up.color}
                strokeWidth={edge.strokeWidth}
                strokeLinejoin="round"
              />
            )}
            {down !== undefined && paths.down !== "" && (
              <path
                data-down
                d={paths.down}
                fill={down.color}
                fillOpacity={edge.fillOpacity}
                stroke={edge.strokeWidth === 0 ? "none" : down.color}
                strokeWidth={edge.strokeWidth}
                strokeLinejoin="round"
              />
            )}
          </g>
        );
      })}
    </>
  );
}

/**
 * A mirrored pair's zero line: one solid rule when there is no gap (the
 * markup every caller drew before gapRule existed), otherwise solid pieces
 * over the readings and a dotted rule over each silent stretch.
 */
function MidRule({
  y,
  w,
  gaps,
}: {
  y: number;
  w: number;
  gaps: readonly { x1: number; x2: number }[];
}) {
  return (
    <>
      {solidSpans(gaps, w).map((s) => (
        <line
          key={`mid-${s.x1}`}
          data-mid
          x1={s.x1}
          x2={s.x2}
          y1={y}
          y2={y}
          stroke={ZERO_STROKE}
          strokeWidth={AXIS_WIDTH}
          shapeRendering="crispEdges"
        />
      ))}
      <GapRules gaps={gaps} y={y} />
    </>
  );
}

/** The dotted rule over each span a small trend has no reading for. */
function GapRules({
  gaps,
  y,
}: {
  gaps: readonly { x1: number; x2: number }[];
  y: number;
}) {
  return (
    <>
      {gaps.map((g) => (
        <line
          key={`gap-${g.x1}`}
          data-gap
          x1={g.x1}
          x2={g.x2}
          y1={y}
          y2={y}
          stroke={GAP_STROKE}
          strokeWidth={GAP_WIDTH}
          strokeDasharray={GAP_DASH}
          strokeLinecap="round"
        />
      ))}
    </>
  );
}

/**
 * Cumulative bands about a midline: the even series stack upward, the odd
 * ones downward, so the envelope of each half is the total in that direction.
 *
 * The even-up / odd-down convention is MirrorMarks', unchanged -- the bands
 * arrive as consecutive in/out pairs, one pair per interface, and layer order
 * is pair order so the same interface sits at the same depth on both sides.
 *
 * ONE peak envelope per half where the tier carries maxima, and never one
 * per layer. A per-layer envelope would state a per-interface throughput no
 * bucket ever held, because the interfaces do not peak in the same bucket.
 * The summed outer edge carries the same bias the fleet cell's own envelope
 * already carries, over the same numbers -- which is what makes the cell and
 * the panel one chart at two sizes rather than two pictures of one day. See
 * mirrorStackBands.
 */
function MirrorStackMarks({
  series,
  w,
  h,
  pad,
  highlight,
}: {
  series: ChartSeries[];
  w: number;
  h: number;
  max: number;
  pad: number;
  highlight?: string;
}) {
  const ups = series.filter((_, i) => i % 2 === 0);
  const downs = series.filter((_, i) => i % 2 === 1);
  // The same weights the plain mirror uses, at this chart's own density.
  // This half used to hard-code the roomy pair whatever the density, so a
  // mirrored STACK folded to one point per pixel drew an outline where the
  // plain mirror had already learned not to.
  const edge = mirrorEdge(w, longest(series), pad);
  // The bands where the tier has them, and only when EVERY layer of that
  // half carries one: a half summed from some peaks and some means is a
  // total of two different measurements.
  const rows = (of: ChartSeries[]): (number | null)[][] | undefined =>
    of.length > 0 && of.every((s) => s.band && s.band.length > 0)
      ? of.map((s) => s.band!)
      : undefined;
  const upPeaks = rows(ups);
  const downPeaks = rows(downs);
  const paths = mirrorStackBands(
    ups.map((s) => s.values),
    downs.map((s) => s.values),
    w,
    h,
    pad,
    upPeaks || downPeaks
      ? { up: upPeaks ?? [], down: downPeaks ?? [] }
      : undefined,
  );
  const dim = (s: ChartSeries): number =>
    highlight !== undefined && highlight !== s.name ? 0.35 : 1;
  return (
    <>
      {/* The envelope first of all, so the midline and then the stack sit
          over it. No stroke: it is a region, not a reading. */}
      {paths.envelope.up !== "" && (
        <path
          data-envelope
          data-up
          d={paths.envelope.up}
          fill={ups[0]?.color}
          fillOpacity={0.18}
          stroke="none"
        />
      )}
      {paths.envelope.down !== "" && (
        <path
          data-envelope
          data-down
          d={paths.envelope.down}
          fill={downs[0]?.color}
          fillOpacity={0.18}
          stroke="none"
        />
      )}
      {/* Behind the bands, and half a row down -- see MirrorMarks for both
          reasons. Drawn last it struck a grey rule through the band. */}
      <line
        data-mid
        x1={0}
        x2={w}
        y1={paths.mid + AXIS_WIDTH / 2}
        y2={paths.mid + AXIS_WIDTH / 2}
        stroke={ZERO_STROKE}
        strokeWidth={AXIS_WIDTH}
        shapeRendering="crispEdges"
      />
      {ups.map((s, i) =>
        (paths.up[i] ?? "") === "" ? null : (
          <path
            key={s.name}
            data-series={s.name}
            data-band
            data-up
            d={paths.up[i]!}
            fill={s.color}
            fillOpacity={edge.fillOpacity}
            stroke={edge.strokeWidth === 0 ? "none" : s.color}
            strokeWidth={edge.strokeWidth}
            strokeLinejoin="round"
            opacity={dim(s)}
          />
        ),
      )}
      {downs.map((s, i) =>
        (paths.down[i] ?? "") === "" ? null : (
          <path
            key={s.name}
            data-series={s.name}
            data-band
            data-down
            d={paths.down[i]!}
            fill={s.color}
            fillOpacity={edge.fillOpacity}
            stroke={edge.strokeWidth === 0 ? "none" : s.color}
            strokeWidth={edge.strokeWidth}
            strokeLinejoin="round"
            opacity={dim(s)}
          />
        ),
      )}
    </>
  );
}

/** Cumulative bands, whose silhouette is the total rather than the top layer. */
function StackMarks({
  series,
  w,
  h,
  max,
  pad,
  highlight,
  bandStroke,
}: {
  series: ChartSeries[];
  w: number;
  h: number;
  max: number;
  pad: number;
  highlight?: string;
  bandStroke: number;
}) {
  const bands = stackBands(
    series.map((s) => s.values),
    w,
    h,
    max,
    pad,
  );
  return (
    <>
      {series.map((s, i) =>
        (bands[i] ?? "") === "" ? null : (
          <path
            key={s.name}
            data-series={s.name}
            data-band
            d={bands[i]!}
            fill={s.color}
            // Opaque unless the caller asks otherwise. A band used to be
            // drawn at 0.55 "so it stays readable through the one above it",
            // which is not a thing that happens: stackBands emits band k as
            // the ribbon between running total k-1 and running total k, so
            // the bands are disjoint and there is nothing behind any of them
            // except the grid. All that blanket translucency bought was the
            // dotted gridline showing THROUGH the data -- and where a
            // gridline crossed a band's own edge stroke, that edge read as
            // broken. A grid is furniture; it belongs behind what it
            // measures, which means being hidden by it.
            //
            // A SWEPT stack asks for it back, and pays for it differently:
            // there hue is doing the separating, and a translucent mass with
            // separable layers is what keeps a full spectrum from reading as
            // a row of category blocks. See SWEPT_FILL_OPACITY in size.ts,
            // and note that the semantic stacks must never pass it.
            fillOpacity={s.fill ?? 1}
            stroke={s.color}
            strokeWidth={bandStroke}
            strokeLinejoin="round"
            opacity={highlight !== undefined && highlight !== s.name ? 0.35 : 1}
          />
        ),
      )}
    </>
  );
}

/** Independent lines, optionally filled to the baseline. */
function LineMarks({
  series,
  w,
  h,
  max,
  pad,
  highlight,
  floor,
  filled,
  gapRule = false,
}: {
  series: ChartSeries[];
  w: number;
  h: number;
  max: number;
  pad: number;
  highlight?: string;
  floor: number;
  filled: boolean;
  gapRule?: boolean;
}) {
  // One weight for the whole panel, read off the series count rather than
  // per series: every fill on this chart shares the baseline, so what makes
  // an overlap dark is how many of them there are.
  const fillOpacity = areaFillOpacity(series.length);
  // A series with readings bridges its own gaps at its own level (see
  // gapBridges). The baseline rule is left for a chart with no LINE reading
  // anywhere in the window -- an envelope alone included: there is no level
  // to continue, and a box with no line reads as a rendering fault. Raised
  // half a stroke so the dots are not clipped on a strip drawn with pad 0.
  const gaps =
    gapRule && series.every((s) => s.values.every((v) => v === null))
      ? gapSpans(
          series.map((s) => s.values),
          w,
          pad,
        )
      : [];
  return (
    <>
      <GapRules gaps={gaps} y={h - Math.max(pad, GAP_WIDTH / 2)} />
      {series.map((s) => {
        const { paths, points } = linePath(s.values, w, h, floor, max, pad);
        const bridges = gapRule
          ? gapBridges(s.values, w, h, floor, max, pad, GAP_WIDTH / 2)
          : [];
        const areas = filled ? areaPath(paths, w, h, pad) : [];
        // The envelope, where the tier carries a peak column: the bucket's
        // max as a pale area under the mean that is the line. Drawn first so
        // the reading sits over it, and with no stroke -- it is a region, not
        // a value, and an edge on it would compete with the line that is.
        //
        // The same layer MirrorMarks draws for a mirrored pair. It was that
        // branch alone for a while, and the guard in bandsFor said so, which
        // meant an unstacked rate chart threw away the max its own tier had
        // materialised. Same pair, same meaning, either mark.
        const bandAreas =
          s.band && s.band.length > 0
            ? areaPath(linePath(s.band, w, h, floor, max, pad).paths, w, h, pad)
            : [];
        const dimmed = highlight !== undefined && highlight !== s.name;
        return (
          <g key={s.name} data-series={s.name} opacity={dimmed ? 0.35 : 1}>
            {bandAreas.map((d, i) => (
              <path
                key={`band-${i}`}
                data-band
                d={d}
                fill={s.color}
                fillOpacity={0.18}
                stroke="none"
              />
            ))}
            {areas.map((d, i) => (
              <path
                key={`area-${i}`}
                data-area
                d={d}
                fill={s.color}
                fillOpacity={fillOpacity}
                stroke="none"
              />
            ))}
            {/* Behind the line, so its round cap covers the bridge's first
                dot where the two meet. */}
            {bridges.map((b) => (
              <line
                key={`gap-${b.x1}`}
                data-gap
                x1={b.x1}
                y1={b.y1}
                x2={b.x2}
                y2={b.y2}
                stroke={GAP_STROKE}
                strokeWidth={GAP_WIDTH}
                strokeDasharray={GAP_DASH}
                strokeLinecap="round"
              />
            ))}
            {paths.map((d, i) => (
              <path
                key={`line-${i}`}
                data-line
                d={d}
                fill="none"
                stroke={s.color}
                strokeWidth={1.5}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
            {points.map((p, i) => (
              <path
                key={`point-${i}`}
                data-line
                data-point
                d={dotPath(p.x, p.y)}
                fill={s.color}
                stroke="none"
              />
            ))}
          </g>
        );
      })}
    </>
  );
}

/** One empty list, so a chart without markers keeps its grouping memo. */
const NO_MARKERS: readonly ChartMarker[] = [];

/**
 * Markers closer than this, in pixels of the drawn plot, are one group.
 * Room for a glyph and a two-digit count beside it: at 10 px the counts ran
 * into the next group's glyph.
 */
export const MARKER_GAP_PX = 24;

export const SEVERITY_RANK = { info: 0, warning: 1, critical: 2 } as const;

/** Markers sharing pixels, drawn as one. */
export interface MarkerGroup extends ChartMarker {
  count: number;
  /** Where its last member falls; `fraction` is its first. */
  last: number;
}

/**
 * The marker a point on the time axis is at: the nearest one drawn, within
 * `reach`. A whole marker or none, never the events around the point, so what
 * is said about it is what its glyph and its count promise.
 */
export function markerAt(
  groups: readonly MarkerGroup[],
  fraction: number,
  reach: number,
): MarkerGroup | null {
  let best: MarkerGroup | null = null;
  let distance = reach;
  for (const g of groups) {
    const d = Math.abs(g.fraction - fraction);
    if (d < distance || (best === null && d === distance)) {
      best = g;
      distance = d;
    }
  }
  return best;
}

/**
 * Folds markers that would draw on top of each other into one group each.
 *
 * Every event used to draw its own rule. At 12mo a day is about two pixels,
 * so a busy day drew dozens of dashed rules into one hatched block that said
 * nothing about any of them -- and how soon that happens depends on how many
 * events there are, not on the range. Grouped by distance in the plot's own
 * pixels it holds for any range and any count: 1h with three events draws
 * exactly what it always drew; a year draws at most one mark per gap.
 *
 * A group is drawn at its FIRST member, in the group's WORST severity, so a
 * failure is never hidden behind an info line. At the first member rather
 * than at the mean: a mean is a moment when nothing may have happened, where
 * the cursor then finds no event; and since every group starts at
 * least one gap after the previous group's start, drawn positions are a gap
 * apart too, so a count never runs into the next glyph. Anchored rather than
 * chained, a steady trickle of events cannot grow one group across the axis.
 */
export function groupMarkers(
  markers: readonly ChartMarker[],
  widthPx: number,
  gapPx: number = MARKER_GAP_PX,
): MarkerGroup[] {
  const sorted = [...markers].sort((a, b) => a.fraction - b.fraction);
  const gap = widthPx > 0 ? gapPx / widthPx : 0;
  const groups: { start: number; members: ChartMarker[] }[] = [];
  for (const m of sorted) {
    const last = groups[groups.length - 1];
    if (last && m.fraction - last.start < gap) last.members.push(m);
    else groups.push({ start: m.fraction, members: [m] });
  }
  return groups.map(({ start, members }) => {
    const first = members[0]!;
    let worst = first;
    for (const m of members)
      if (SEVERITY_RANK[m.severity] > SEVERITY_RANK[worst.severity]) worst = m;
    const mixed = members.some((m) => m.severity !== first.severity);
    const label =
      members.length === 1
        ? first.label
        : mixed
          ? `${members.length} events, worst: ${worst.label}`
          : `${members.length} events, first: ${first.label}`;
    return {
      fraction: start,
      severity: worst.severity,
      label,
      count: members.length,
      last: members[members.length - 1]!.fraction,
    };
  });
}

/**
 * One event, or one group of events sharing pixels: a dashed rule down the
 * plot, its glyph at the top edge, and the group's size beside the glyph.
 *
 * Mapped across the same inset rect as the crosshair, so a marker and the
 * cursor resting on its bucket draw on one line. Faint on purpose -- it
 * annotates the series, it is not one.
 */
function Marker({
  marker,
  rect,
  plot,
}: {
  marker: MarkerGroup;
  rect: PlotRect;
  plot: PlotRect;
}) {
  const f = Math.min(1, Math.max(0, marker.fraction));
  const x = rect.left + f * (rect.right - rect.left);
  const ink = MARKER_INK[marker.severity];
  // The glyph needs a few pixels above the plot; a bare sparkline has none,
  // so it sits just inside the top edge instead of being cut off.
  const top = Math.max(plot.top, 4);
  // The count reads beside the glyph, on the side with room: left of a group
  // near the right edge, where the newest events pile up.
  const countRight = x < (rect.left + rect.right) / 2;
  return (
    <g data-marker={marker.severity} data-count={marker.count}>
      <title>{marker.label}</title>
      {marker.count > 1 && (
        <text
          x={countRight ? x + 6 : x - 6}
          y={top + 3}
          textAnchor={countRight ? "start" : "end"}
          fontSize={9}
          fill={ink}
          className="markercount"
        >
          {marker.count}
        </text>
      )}
      <line
        x1={x}
        x2={x}
        y1={top}
        y2={plot.bottom}
        stroke={ink}
        strokeOpacity={0.55}
        strokeDasharray="2 3"
      />
      {marker.severity === "warning" && (
        <path
          d={`M${x} ${top - 3}l4.5 7.5h-9z`}
          fill="var(--surface)"
          stroke={ink}
          strokeWidth={1.5}
        />
      )}
      {marker.severity === "critical" && (
        <circle cx={x} cy={top} r={3.5} fill={ink} />
      )}
      {marker.severity === "info" && (
        <rect x={x - 2.5} y={top - 2.5} width={5} height={5} fill={ink} />
      )}
    </g>
  );
}

/**
 * The rule and dots marking the hovered bucket.
 *
 * A null bucket gets the rule but no dot: the rule says WHERE, the dot says
 * HOW MUCH, and at a hole there is no value to mark. Drawing one at zero
 * would state a reading the host never reported.
 */
function Crosshair({
  rect,
  plot,
  mirror,
  index,
  count,
  series,
  max,
  min,
  mirrored,
  stacked,
  mirrorStacked,
}: {
  rect: PlotRect;
  /** The MARK rect -- see the mirrored branch of `cy`. */
  plot: PlotRect;
  /** The ceilings the mirrored marks were drawn against, from
   * mirrorCeilings(). Ignored by every other mark. */
  mirror: { up: number; down: number; zero: number };
  index: number;
  count: number;
  series: ChartSeries[];
  max: number;
  min: number;
  mirrored: boolean;
  stacked: boolean;
  mirrorStacked: boolean;
}) {
  if (count <= 0) return null;
  const fraction = count <= 1 ? 0 : index / (count - 1);
  const cx = xAt(rect, fraction);

  /* Where a plain STACK's bands actually are, vertically.
   *
   * Same reason the mirrored branch reads `plot`: the bands are inset by
   * BAND_Y_PAD (half their own edge) rather than by `pad`, so a dot placed
   * in the axis rect sits `pad - BAND_Y_PAD` off the band it names -- at the
   * ceiling and at the baseline both, and only at mid-scale not at all.
   * Horizontally unchanged, so the rule and the dot stay on one column. */
  const stackRect = {
    ...rect,
    top: plot.top + BAND_Y_PAD,
    bottom: plot.bottom - BAND_Y_PAD,
  };

  /**
   * Where the mirrored marks put their zero line, in the MARK rect.
   *
   * The same arithmetic mirrorPaths' and mirrorStackBands' placeZero() do,
   * because a dot has to land on the band it names. It used to assume zero
   * at mid-height and both halves divided by `max`, which was true only
   * while a mirror was drawn on one shared ceiling: on a host pulling four
   * times what it pushes every dot sat a quarter of the box from its own
   * band.
   */
  const mirrorH = plotHeight(plot);
  const mirrorSpan = mirror.up + mirror.down;
  const mirrorMid = ((): number => {
    if (mirrorSpan === 0) return mirrorH / 2;
    let z = Math.round((mirrorH * mirror.up) / mirrorSpan);
    if (mirror.up > 0) z = Math.max(z, 1);
    if (mirror.down > 0) z = Math.min(z, mirrorH - 1);
    return z;
  })();

  /**
   * Whether the stack band `i` belongs to is broken at this index.
   *
   * The same test the geometry makes, and it has to be: a mirrored stack's
   * halves are every other series, so a hole in the up half leaves the down
   * half whole. A non-stacked mark has no stack to break.
   */
  const stackBroken = (i: number): boolean => {
    if (!stacked && !mirrorStacked) return false;
    const step = mirrorStacked ? 2 : 1;
    for (let k = i % step; k < series.length; k += step) {
      const v = series[k]?.values[index];
      if (v === null || v === undefined) return true;
    }
    return false;
  };

  return (
    <g data-crosshair>
      <line
        data-cursor
        x1={cx}
        x2={cx}
        y1={rect.top}
        y2={rect.bottom}
        stroke="var(--accent)"
        strokeWidth={1}
        strokeDasharray="3 2"
        opacity={0.75}
      />
      {series.map((s, i) => {
        const v = s.values[index];
        if (v === null || v === undefined) return null;
        // A stack draws band k at the RUNNING TOTAL through k, so a dot at
        // the raw value points at whatever band happens to sit at that
        // height -- on a per-core stack every dot bunched near the baseline
        // while its own band was somewhere above.
        // A mirrored stack has the same problem on each half, one series in
        // two: band 4 is drawn on top of bands 0 and 2, never on top of the
        // outbound bands between them.
        const stackedTo = mirrorStacked
          ? runningTotal(series, index, i, 2)
          : stacked
            ? runningTotal(series, index, i)
            : null;
        // Both stack geometries break EVERY band of a stack at an index
        // where any of that stack's series is null -- the running total is
        // undefined there for the layers below the hole as much as for the
        // ones above it. So the whole stack loses its dots, not just the
        // layers over the gap: a dot at a raw value there would float over a
        // hole, stating a height nothing was drawn at. The rule the
        // docstring gives for a null bucket applies to the stack a band
        // belongs to, not only to the band itself.
        if (stackBroken(i)) return null;
        const shown = stackedTo ?? v;
        const t = max === min ? 0.5 : (shown - min) / (max - min);
        const direction = i % 2 === 0 ? -1 : 1;
        // Clamped to the room the half actually has, exactly as the geometry
        // clamps its bars: a reading at the peak is a whole pixel of
        // rounding away from the edge of the box.
        const room = direction === -1 ? mirrorMid : mirrorH - mirrorMid;
        // The two mirrored geometries scale a half differently by a fraction
        // of a pixel -- mirrorPaths divides the combined span into the whole
        // box, mirrorStackBands divides one half's ceiling into the room
        // that half was given -- and the difference is the rounding of the
        // midline. Each dot follows the one that drew its own band.
        const halfCeiling = direction === -1 ? mirror.up : mirror.down;
        const reach = mirrorStacked
          ? halfCeiling === 0
            ? 0
            : (shown / halfCeiling) * room
          : mirrorSpan === 0
            ? 0
            : (shown / mirrorSpan) * mirrorH;
        const cy = mirrored
          ? plot.top + mirrorMid + direction * Math.min(reach, room)
          : yAt(stacked ? stackRect : rect, t);
        return (
          <circle
            key={s.name}
            data-cursor-dot
            cx={cx}
            cy={cy}
            r={3.5}
            fill={s.color}
            stroke="var(--surface)"
            strokeWidth={1.5}
          />
        );
      })}
    </g>
  );
}
