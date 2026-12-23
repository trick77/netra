import type { CSSProperties, ReactNode } from "react";
import { ABSENT } from "../lib/format";
import { SEVERITY_CLASS, type FillSeverity } from "./Meter";
import { useMeasuredWidth } from "./charts/useMeasuredWidth";
import {
  LANE_HEIGHT,
  READING_SPARK_MIN,
  READING_CARD_HEIGHT,
  READING_SPARK_HEIGHT,
  READING_SPARK_MAX,
  READING_SPARK_WIDTH,
} from "./charts/size";

/**
 * One reading in a list: the figure, what it is measured against, and its
 * trend. The fleet's CPU, Memory, Filesystem and Traffic cells draw every
 * reading with this, so a host card and a host row say the same thing the
 * same way.
 *
 * ONE mark per quantity. The cell it replaces drew each reading three times
 * -- a sparkline, a ten-cell bar and the figure, in three weights -- and a
 * row of twelve such cells was noise. The figure carries the value and its
 * severity; the trend carries the history, on a fixed scale wherever the
 * quantity has one, so how full it is still shows as how high it sits.
 *
 * Two layouts of the same parts:
 *  - "cell": a table cell. Figure left, a READING_SPARK_WIDTH trend right,
 *    the measured-against line under both.
 *  - "card": a host card. Label, measured-against and figure on one line,
 *    the trend under it across the card's whole width (measured, since a
 *    card's width is the grid's to decide).
 *  - "lane": a row of the host Overview's shared time axis. Name, figure and
 *    measured-against in a fixed column, the trend across the rest, so every
 *    lane's plot starts and ends at the same x (ReadingLanes).
 */
export type ReadingLayout = "cell" | "card" | "lane";

/** The trend at the size the layout gives it, or null for none. */
export type TrendAt = (width: number, height: number) => ReactNode;

// What a card's trend is drawn at before its first measurement (and in
// jsdom, which never lays anything out).
const CARD_FALLBACK_WIDTH = 340;

export function TrendReading({
  figure,
  under,
  trend,
  layout = "cell",
  fluid = false,
  label,
  rule = null,
}: {
  /** The value: a <Figure> for a percentage, the rates for traffic. Null
   * prints nothing -- a cell with no reading never shows a dash. */
  figure: ReactNode;
  /** What the figure is measured against: "of 8 cores", a mount. */
  under?: ReactNode;
  trend: TrendAt;
  layout?: ReadingLayout;
  /** In a cell, let the trend take the width the column gives it instead of
   * READING_SPARK_WIDTH -- for columns a table hands its spare width to.
   * Between READING_SPARK_MIN and READING_SPARK_MAX. */
  fluid?: boolean;
  /** The quantity's name. Only a card prints it: a table cell has its
   * column header. */
  label?: string;
  /** A lane's dashed threshold, 0-100 on its 0-100 trend. */
  rule?: number | null;
}) {
  // A fluid cell starts at the fixed width, not the card's: its column can
  // be narrower than 340, and an unshrinkable spark (.tablewrap svg.spark)
  // drawn wider than its column spills over the next one until the first
  // measurement lands.
  const { ref, width } = useMeasuredWidth<HTMLDivElement>(
    layout === "cell" ? READING_SPARK_WIDTH : CARD_FALLBACK_WIDTH,
  );
  if (layout === "lane") {
    return (
      <div className="lane">
        <div className="lane-head">
          <span className="k" title={label}>
            {label}
          </span>
          {/* A dash, unlike a cell: the lane keeps its place while the
              cursor crosses a gap, and an empty one would read as broken. */}
          <span className="lane-fig">
            {figure ?? <span className="fig absent">{ABSENT}</span>}
          </span>
          {under !== undefined && <span className="u">{under}</span>}
        </div>
        <div className="lane-plot" ref={ref}>
          {trend(width, LANE_HEIGHT)}
          {rule !== null && (
            <span
              className="lane-rule"
              // The same 2px inset Sparkline draws its extent across.
              style={{ top: `calc(2px + ${1 - rule / 100} * (100% - 4px))` }}
              aria-hidden="true"
            />
          )}
        </div>
      </div>
    );
  }
  // Classes are tr-card / tr-cell, never card / cell: .card is the app's
  // panel component and would box every reading in its own frame.
  if (layout === "card") {
    return (
      <div className="treading tr-card">
        <div className="treading-head">
          {label !== undefined && <span className="k">{label}</span>}
          {under !== undefined && <span className="u">{under}</span>}
          <span className="treading-fig">{figure}</span>
        </div>
        <div className="treading-trend" ref={ref}>
          {trend(width, READING_CARD_HEIGHT)}
        </div>
      </div>
    );
  }
  return (
    <div
      className={fluid ? "treading tr-cell tr-fluid" : "treading tr-cell"}
      // A fluid trend's track never goes under READING_SPARK_MIN, where a
      // trend stops being one. Nor over
      // READING_SPARK_MAX: past that the column's spare width is gap, held
      // by a trailing 1fr track so the line under both (.u, which spans
      // every track) still gets the whole cell for a long mount path.
      // Inline, so floor and cap are the constants themselves and not CSS
      // copies of them.
      style={
        fluid
          ? {
              gridTemplateColumns: `auto minmax(${READING_SPARK_MIN}px, ${READING_SPARK_MAX}px) 1fr`,
            }
          : undefined
      }
    >
      <span className="treading-fig">
        {/* A fluid trend starts where the figure ends, so the figure gets a
            floor (.treading-slot): "6 %", "100 %" and a silent host's
            missing figure all start their trend at one x down a column. A
            floor on an inner box rather than a min-width on the grid item,
            which would replace the item's automatic minimum and let wider
            content (the traffic rates) overflow into the trend. */}
        {fluid ? <span className="treading-slot">{figure}</span> : figure}
      </span>
      <span className="treading-trend" ref={fluid ? ref : undefined}>
        {trend(
          fluid
            ? Math.min(READING_SPARK_MAX, Math.max(READING_SPARK_MIN, width))
            : READING_SPARK_WIDTH,
          READING_SPARK_HEIGHT,
        )}
      </span>
      {under !== undefined && <span className="u">{under}</span>}
    </div>
  );
}

/**
 * A percentage as a reading's figure: rounded, the unit a step smaller, and
 * in its severity's text ink when the caller gives it one. The percentage
 * alone never earns a colour: see trendColor.
 */
export function Figure({
  pct,
  label,
  severity = "ok",
}: {
  pct: number;
  label?: string;
  severity?: FillSeverity;
}) {
  const className = `fig ${SEVERITY_CLASS[severity]}`;
  return (
    // role="img" with the name, when there is one: aria-label on a bare span
    // is ignored by screen readers, and the figure replaced a meter that
    // announced "CPU now, 40" -- without a role it read a bare "40%".
    <span
      className={className}
      role={label === undefined ? undefined : "img"}
      aria-label={
        label === undefined ? undefined : `${label} ${Math.round(pct)} %`
      }
      // The fleet's compact rows draw it as a thin bar where the trend has
      // no room (.hosttable below 900px).
      style={
        { "--pct": `${Math.min(100, Math.max(0, pct))}%` } as CSSProperties
      }
    >
      {Math.round(pct)}
      <small>%</small>
    </span>
  );
}
