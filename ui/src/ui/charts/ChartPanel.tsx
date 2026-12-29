// The card that wraps a chart with a title, unit, latest value, legend and
// (when applicable) either a "not collected" state or a clamped-window
// notice. `unavailable` is a product requirement, not a nicety: netra's
// collector contract is that something which cannot run says why, and this
// panel is where that contract reaches the UI. It was built for the IP and
// ICMP families, which had no columns in the schema at all; those are
// collected now, and per-container networking is the remaining caller.
import {
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  fractionAt,
  indexAt,
  momentAt,
  timeAt,
  useSharedCursor,
  type TimedEvent,
} from "./cursor";
import type { ChartMarker, MarkerGroup } from "./Chart";
import { EventStrip, eventsIn, type Extent } from "./EventStrip";
import { HeaderReadings } from "./HeaderReadings";
import { ABSENT } from "../../lib/format";
import { extent, mirrorPeaks } from "./geometry";
import { mirroredTicks, niceTicks, timeTicks } from "./ticks";
import { labelWidth, widestLabel } from "./plot";
import type { OverlaySeries } from "./Overlay";
import { hasLegend, Overlay } from "./Overlay";
import { peak } from "./scale";
import { useMeasuredWidth } from "./useMeasuredWidth";
import { InfoTip } from "../InfoTip";

/** A single plotted series. Re-exported as `Band` because that is the name
 * the task brief uses for ChartPanel's `series` prop. */
export type Band = OverlaySeries;

export interface ChartPanelProps {
  title: string;
  /**
   * One or two sentences on what this panel measures and what a bad reading
   * looks like, shown behind an (i) beside the title.
   *
   * Given ONLY where the title is not enough -- a panel without it draws no
   * glyph, and that absence is the signal that there was nothing to say. See
   * InfoTip, and PanelSpec.about for the copy itself.
   */
  about?: string;
  /** Printed after every value but the axis's. Give one only when `fmt` does NOT already
   * carry it: percent() and bytes() name their own units, and a panel that
   * passes both renders "12 % %". A rate is the case that needs it -- bytes()
   * formats the magnitude, and only "B/s" says it is per second. */
  unit?: string;
  series?: Band[];
  max?: number;
  /**
   * A fixed floor for a non-stacked panel, overriding the data's own
   * minimum.
   *
   * Auto-scaling from the data is right for a series with no natural zero --
   * a sensor between 44 and 47 degrees must not be drawn flat against a 0-47
   * box -- and wrong for one whose scale IS the reading: filesystem usage
   * read against its own 88-95 extent looks like a crisis on every host.
   * A stacked panel is drawn from zero regardless.
   */
  min?: number;
  fmt?: (n: number | null) => string;
  /** The sentence from windowNotice() (lib/metrics.ts): a truncated result,
   * or a column this tier does not carry. Rendered verbatim, so a series
   * that is incomplete rather than merely quiet never reads as data.
   *
   * No longer a clamped WINDOW -- that says itself in the chart's own extent
   * and the axis under it, and the sentence it used to get named a storage
   * tier the reader had never picked. */
  notice?: string | null;
  /** The reason this metric family has no data at all, e.g. "no ICMP
   * columns in the schema". Presence of this prop switches the whole panel
   * to the dashed not-collected state instead of drawing an empty chart. */
  unavailable?: string;
  /**
   * What the unavailable state calls itself. Defaults to "Not collected",
   * which is the usual cause and the wrong words for all of them.
   *
   * A memory panel on a host that reported mem_used and mem_free but never
   * mem_total is not a panel with no data -- the bands are right there, and
   * only the scale to read them against is missing. Saying "not collected"
   * about it is the same conflation this file refuses everywhere else, and
   * it would send a reader looking for a broken collector.
   */
  unavailableHeadline?: string;
  width?: number;
  height?: number;
  highlight?: string;
  /** Draw the series as a cumulative stack instead of independent lines. */
  stacked?: boolean;
  /** Fill the area under each line regardless of the derived rule below.
   * For a pinned panel whose floor is nevertheless the reading's own -- a
   * percent-full disk against 0-100. Left unset, the fill is derived: on
   * wherever nothing is pinned, off otherwise. */
  filled?: boolean;
  /** Whether the chart names its series underneath. Off for the per-core
   * stack, where the list is longer than the chart. */
  legend?: boolean;
  /** A value to mark with a dashed rule, e.g. a host's total memory. */
  reference?: number;
  /** Draw the series as mirrored in/out pairs about a midline. */
  mirrored?: boolean;
  /**
   * The ladder the value ticks step on: 1000 for a decimal quantity, 1024
   * for one formatted with binaryBytes.
   *
   * It has to be told rather than inferred, because a formatter is an opaque
   * function -- and getting it wrong is not subtle. A 16 GiB host ticked
   * decimally labels 1.9 / 3.7 / 5.6 / 7.5 GiB, every number ragged; in base
   * 1024 the same axis reads 2 / 4 / 6 / 8 / 12 / 16 GiB. Memory is the only
   * family that needs it.
   */
  tickBase?: 1000 | 1024;
  /** Formats the HEADLINE only, defaulting to `fmt`. The two are separate
   * because they answer to different neighbours: `fmt` also renders the
   * axis and the hovered readings, where every number stands alone, while the
   * headline sits beside the panel's title and can afford to carry the ceiling with it -- "used 20.4 · 31 GiB".
   * An axis whose every tick repeated the ceiling would be unreadable. */
  nowFmt?: (n: number | null) => string;
  /** A headline value that is NOT series[0]'s latest.
   *
   * Giving it also suppresses the series name, and that is the point rather
   * than a side effect: the label exists to say WHOSE number the headline is,
   * so a number belonging to no single series must not wear one. The
   * per-core CPU stack is the case -- series[0] is core 0, and headlining one
   * arbitrary core beside a shape that is the whole machine states a fact
   * about the host that is not true of it. */
  nowValue?: number | null;
  /** Hide the value axis. For a stack whose height is a shape
   * rather than a quantity -- unnormalised per-core CPU runs to N x 100 --
   * an axis would put a number on something that does not mean one. */
  hideAxis?: boolean;
  /** The answered window, for the time axis and the crosshair. */
  window?: { from: string; to: string } | null;
  /**
   * A reading that QUALIFIES this chart, drawn under it inside the panel.
   *
   * For the container memory meter, which has to sit with the memory chart it
   * is the ceiling for. Rendered outside the panel it landed after the whole
   * small-multiples grid closed -- so it read as a footnote to the last panel
   * in the grid (Disk I/O) rather than to Memory, at every viewport width.
   *
   * Deliberately NOT rendered by the `unavailable` branch: a panel that
   * collected nothing has no reading to qualify, and a meter under "Not
   * collected" would be the empty chart that branch exists to prevent.
   */
  footer?: ReactNode;
  /**
   * Events in this window, drawn as markers on the chart and put into words
   * in a strip under it when the pointer is at one; a press pins all that
   * marker stands for. Given to the lead charts of a tab only: on every small trend they
   * would be noise, and the same event drawn twenty times says nothing more
   * than once. Given at all, empty included, the strip keeps its place.
   */
  events?: readonly TimedEvent[];
}

/**
 * The shortest panel that still reads as a chart with an axis.
 *
 * Below this the two value labels and the row of time labels crowd the plot
 * they describe. The panels this component actually draws are 112 tall; the
 * threshold exists so a caller passing an explicit small height gets the
 * bare shape it asked for rather than a collapsed plot.
 */
const AXIS_MIN_HEIGHT = 80;

/** The header line's own measures: the title's type, the gap between its
 * parts and the (i). In index.css too, .smp .t. */
const TITLE_FONT_PX = 14;
const HEADER_GAP = 8;
const INFO_PX = 13;

/** One empty list, so a panel without events keeps its marker memo. */
const NO_EVENTS: readonly TimedEvent[] = [];

export function ChartPanel({
  title,
  about,
  unit,
  series = [],
  max,
  min,
  fmt,
  notice,
  unavailable,
  unavailableHeadline = "Not collected",
  width = 260,
  // Tall enough to carry an axis: two value labels and three time labels, so
  // the panel answers "how much, and when" on its own.
  height = 112,
  highlight,
  stacked,
  filled: filledProp,
  legend,
  reference,
  nowFmt,
  nowValue,
  mirrored,
  hideAxis,
  tickBase = 1000,
  window: answered = null,
  footer,
  events: givenEvents,
}: ChartPanelProps) {
  const events = givenEvents ?? NO_EVENTS;
  // The width the CARD gives the chart, not the constant it used to be drawn
  // at -- see useMeasuredWidth for why the SVG is redrawn rather than scaled
  // up. Called before the `unavailable` return below because a hook cannot
  // sit behind a branch, and the measurement starts when the plot appears
  // rather than on mount, which is the case that branch creates: a panel
  // waiting on its family renders the not-collected card first and has no
  // plot to measure yet.
  const { ref: plotRef, width: plotWidth } =
    useMeasuredWidth<HTMLDivElement>(width);

  // The crosshair. Shared with every chart of the section when a provider
  // wraps it, this panel's own otherwise; either way a moment, turned into
  // this panel's bucket through its own window. See cursor.tsx.
  const id = useId();
  const shared = useSharedCursor();
  const [ownAt, setOwnAt] = useState<number | null>(null);
  const at = shared ? shared.at : ownAt;
  const hovered = shared ? shared.owner === id : ownAt !== null;
  const buckets = series.reduce((n, s) => Math.max(n, s.values.length), 0);
  const cursor = indexAt(at, answered, buckets);
  const onCursorChange =
    answered === null
      ? undefined
      : (index: number | null) => {
          const next = index === null ? null : timeAt(index, answered, buckets);
          if (!shared) setOwnAt(next);
          else if (next === null) shared.clear(id);
          else shared.set(next, id);
        };

  // The events this window covers, placed on its axis. One outside it -- a
  // poll that has not caught up, an event a second past `to` -- is dropped
  // rather than pinned to an edge where it would claim the wrong moment.
  // Memoised so the chart's grouping memo holds across cursor moves.
  const markers = useMemo(() => {
    const out: ChartMarker[] = [];
    for (const e of events) {
      const fraction = fractionAt(e.at, answered);
      if (fraction !== null)
        out.push({ fraction, severity: e.severity, label: e.label });
    }
    return out;
  }, [events, answered]);
  const span =
    answered === null ? 0 : Date.parse(answered.to) - Date.parse(answered.from);
  /** What a marker stands for, in time: its place on the axis moves with every
   * poll, its events do not. */
  const extentOf = (marker: MarkerGroup | null): Extent | null => {
    const from = marker && momentAt(marker.fraction, answered);
    const to = marker && momentAt(marker.last, answered);
    return from === null || to === null ? null : { from, to };
  };

  // The marker the pointer is at. The chart decides which, for the strip, its
  // count and a press alike; see markerAt.
  const [pointed, setPointed] = useState<Extent | null>(null);
  const onMarkerChange = (marker: MarkerGroup | null) => {
    const next = extentOf(marker);
    // The same one on most moves, which then render nothing.
    setPointed((prev) =>
      prev?.from === next?.from && prev?.to === next?.to ? prev : next,
    );
  };
  const near = hovered && pointed !== null ? eventsIn(events, pointed) : [];

  // The marker a press pinned, never the events themselves: the list is read
  // from the current answer, so a poll cannot leave an old one standing. It
  // lapses when its moment leaves the window, when none of its events is
  // left, and when the window changes length: another range is another chart,
  // whose markers stand for other events. A poll may move the length by a
  // bucket.
  const [pin, setPin] = useState<(Extent & { span: number }) | null>(null);
  const twoBuckets = buckets <= 1 ? 0 : (2 * span) / (buckets - 1);
  const pinFraction =
    pin === null || Math.abs(pin.span - span) > twoBuckets
      ? null
      : fractionAt(pin.from, answered);
  const pinned =
    pin === null || pinFraction === null ? [] : eventsIn(events, pin);
  // Dropped, not just hidden, or it would come back with the old range.
  if (pin !== null && pinned.length === 0) setPin(null);

  const panel = useRef<HTMLElement>(null);
  const unpin = () => {
    // The close button leaves with the list; the focus stays in the panel.
    if (panel.current?.contains(document.activeElement))
      panel.current.focus({ preventScroll: true });
    setPin(null);
  };
  // Kept from whatever the panel stands in only when it did something here.
  const onPress = (marker: MarkerGroup | null, event: MouseEvent) => {
    if (pin !== null) unpin();
    else {
      const extent = extentOf(marker);
      if (extent === null) return;
      setPin({ ...extent, span });
    }
    event.stopPropagation();
  };

  // The passes over every value: the ceiling, the floor and the mirror's two
  // halves, each explained where it is used below. Memoised on the series so
  // a crosshair move -- which re-renders every panel sharing the cursor --
  // does not walk every bucket of every series again, and each is skipped
  // when a prop or the mark already answers it. Above the `unavailable`
  // return because a hook cannot sit after one.
  const scan = useMemo(
    () => ({
      peak: max === undefined ? peak(series, stacked, mirrored) : 0,
      floor:
        stacked || min !== undefined
          ? 0
          : extent(series.flatMap((s) => s.values)).min,
      halves: mirrored
        ? mirrorPeaks(
            // The BAND where a series carries one: it is the peak envelope
            // drawn behind the mean and is always the taller of the two, so
            // a ceiling taken from the mean alone would draw the envelope
            // outside the plot.
            series.map((s) =>
              s.band && s.band.length > 0 ? s.band : s.values,
            ),
            stacked ?? false,
          )
        : { up: 0, down: 0 },
    }),
    [series, stacked, mirrored, max, min],
  );

  // A reading in the legend or under the crosshair carries the unit itself.
  // Beside a legend the header is left with the time, and a unit after that
  // would be the time's. The axis keeps the bare number.
  const read = useMemo(
    () =>
      unit === undefined
        ? fmt
        : (n: number | null) => `${fmt ? fmt(n) : String(n)} ${unit}`,
    [fmt, unit],
  );

  if (unavailable !== undefined) {
    return (
      <section
        className="smp na"
        aria-label={`${title}, ${unavailableHeadline.toLowerCase()}`}
      >
        <div className="t">
          <h4>{title}</h4>
          {/* On the not-collected panel too. This is exactly where a reader
              wants to know what the panel WOULD have shown -- "TCP listen
              queue, not collected" says nothing at all on its own. */}
          {about !== undefined && <InfoTip text={about} label={title} />}
        </div>
        <div className="box">
          <span>{unavailableHeadline}</span>
          <span>{unavailable}</span>
        </div>
      </section>
    );
  }

  // The ceiling the plot is drawn against, when no explicit one is given.
  //
  // peak() rather than a second copy of the rules here, and that is the fix
  // for a real defect. This used to be three hand-written branches ending in
  // `extent(series.flatMap((s) => s.values)).max`, which reads the LINE and
  // nothing else. Every panel is handed a banded pair where its columns
  // allow one, and the band is the bucket peak, which
  // is always the taller of the two. linePath() does not clamp -- see the
  // note beside peak()'s own unstacked branch -- so an unpinned line panel
  // scaled to its mean drew the envelope outside the plot and clipped off
  // exactly the burst it exists to show. Interrupts, load averages, running
  // processes and disk await are all unpinned line panels.
  //
  // The stack and mirrored-stack rules it replaces are peak()'s too, word for
  // word: a stack is as tall as the running TOTAL at an index, and a mirrored
  // stack is two stacks each accumulating every OTHER series, because summing
  // all of them would scale a traffic chart against in-plus-out and neither
  // half is ever that tall.
  const effectiveMax = max ?? scan.peak;

  // The value at the LATEST bucket, trailing nulls included. Filtering the
  // nulls out first and taking the last survivor reported the last value
  // that ever arrived: a host that stopped reporting two buckets ago drew
  // its hole correctly and then printed "43" in bold beside it as the
  // current reading. "The agent is down" must never render as "CPU is at
  // 43" -- absent is absent, never the last number we happen to have.
  // `nowValue` is already reduced by the caller and obeys the same rule: it
  // is the latest BUCKET's value, nulls included, never the last one that
  // happened to arrive.
  const latest =
    nowValue !== undefined ? nowValue : (series[0]?.values.at(-1) ?? null);
  const format = nowFmt ?? fmt;
  const nowText = format ? format(latest) : (latest?.toString() ?? ABSENT);
  // `unit` is printed whenever it is given, formatter or not. Suppressing it
  // for every formatted panel was an over-correction: it fixed percent()
  // with unit="%" printing "12 % %" and broke five panels whose formatter
  // carries a magnitude but not a rate -- the traffic panel showed 1.2 MB
  // for a 1.2 MB/s link, a rate reading as a total. A formatter that
  // already carries its own unit must simply not be given one; that is the
  // caller's contract, and it is stated on the prop.
  // With more than one series the headline is series[0]'s alone, so it says
  // whose it is. A Network panel printing rx's number under a bare unit
  // reads as the panel's total.
  // ...and only when the headline IS a series'. See `nowValue`.
  const nowLabel =
    nowValue === undefined && series.length > 1 ? series[0]?.name : undefined;

  // The axis, in two independent halves.
  //
  // A box shorter than AXIS_MIN_HEIGHT declines both. The axis costs a line
  // of text below the plot and half a line above it, so below that height
  // the furniture takes more of the box than the data does -- and a caller
  // drawing this card at sparkline height wants a sparkline.
  const axis = series.length > 0 && height >= AXIS_MIN_HEIGHT;

  // hideAxis suppresses the VALUE half only, which is what it has always
  // meant: "an axis would put a number on something that does not mean one".
  // Two panels need it and neither is measuring a quantity -- the per-core
  // stack, whose height is cores x 100, and a boolean series, whose 0 and 1
  // are states rather than magnitudes. Both still happened in TIME, so the
  // time axis stays: when a core spiked is a real question about a chart
  // that cannot answer how much.
  const valueAxis = axis && !hideAxis;

  // A named floor before the derived one -- see the `min` prop for which
  // panels have one and why the rest must keep auto-scaling.
  const floor = stacked ? 0 : (min ?? scan.floor);
  // ONE interval, not two or three. niceTicks rounds its step DOWN, so the
  // count it is given is a floor on how many labels come back, not a target:
  // asking for two over a 0-100 axis returns five (20/40/60/80/100), and
  // five labels at 12px do not fit a 58px plot -- they collided in the panel
  // before this was tuned. One interval yields the two or three that do.
  // ChartFigure, with room for eight, asks for more.
  // Fill a line chart's area wherever the floor is the data's own, however
  // many lines it draws.
  //
  // A fill is honest only over a floor the data set: a chart nobody pinned
  // is scaled between its own quietest and loudest readings, so the area under the line is the band the series moved through and the fill is
  // that band. Pin a floor -- a filesystem's fixed 0-100, a memory stack's
  // mem_total -- and the fill becomes a block whose bottom edge is an axis
  // decision instead.
  //
  // It used to ask for a single series as well, because six translucent
  // areas from a common baseline compound where they overlap and a panel of
  // independent lines then reads as a cumulative stack. That is a fact about
  // the WEIGHT of a fill rather than about whether one belongs, and it is
  // answered where the weight is chosen: areaFillOpacity() in size.ts thins
  // each area by the count sharing the baseline. Excluding the multi-series
  // panels instead left the app saying two different things about the same
  // free-scaled reading depending on how many counters a family happens to
  // have -- one line under Load shaded, four under IP statistics bare.
  //
  // Stacks and mirrors are filled by construction and ignore this.
  //
  // A spec can name the answer instead (the `filled` prop): filesystem usage
  // pins 0-100 and is filled anyway, because its pinned 0 is an empty disk
  // and the shade is exactly the reading. The scale is untouched by the
  // override, only the mark.
  const filled =
    filledProp ??
    (!stacked &&
      !mirrored &&
      min === undefined &&
      max === undefined &&
      reference === undefined);

  // The ladder is built from the SAME two peaks the marks are scaled to, so
  // an asymmetric chart gets an asymmetric axis instead of the geometry
  // being forced back onto one shared ceiling by the presence of a ladder.
  const mirrorHalves = scan.halves;
  const yTicks = !valueAxis
    ? undefined
    : mirrored
      ? mirroredTicks(mirrorHalves.up, mirrorHalves.down, 1, tickBase)
      : niceTicks(floor, effectiveMax, 1, tickBase);
  const xTicks =
    !axis || answered === null
      ? undefined
      : timeTicks(
          Date.parse(answered.from),
          Date.parse(answered.to),
          // Three labels is what 260px holds once the value gutter is taken
          // out of it, and a panel drawn wider than that has room for more --
          // a 520px chart with three time labels is a mostly unlabelled
          // axis. timeTicks picks the coarsest step that yields at least
          // this many, so they cannot collide however many are asked for.
          Math.max(3, Math.round(plotWidth / 130)),
        );
  const tickText = (v: number) => (fmt ? fmt(v) : String(v));
  const widest =
    yTicks === undefined
      ? undefined
      : widestLabel(
          yTicks.filter((t) => t.major).map((t) => tickText(t.value)),
        );

  // What the header has beside its title, for the readings to be fitted to.
  const headerRoom =
    plotWidth -
    labelWidth(title, TITLE_FONT_PX) -
    (about !== undefined ? 2 * HEADER_GAP + INFO_PX : HEADER_GAP);

  return (
    <section
      ref={panel}
      className="smp"
      aria-label={`${title} chart`}
      // Focusable by a press, so Escape reaches the panel after one on the
      // plot; not a Tab stop.
      tabIndex={givenEvents === undefined ? undefined : -1}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || pin === null) return;
        e.stopPropagation();
        unpin();
      }}
    >
      <div className="t">
        <h4>{title}</h4>
        {/* Beside the title, not at the right edge: the glyph is a question
            about the words next to it, and .now already owns the right end of
            this row. */}
        {about !== undefined && <InfoTip text={about} label={title} />}
        {cursor !== null && at !== null ? (
          <HeaderReadings
            series={series}
            index={cursor}
            at={at}
            span={span}
            fmt={read}
            total={stacked === true && mirrored !== true}
            legend={hasLegend({ legend, series, highlight })}
            room={headerRoom}
            live={hovered}
          />
        ) : (
          <>
            <span className="now">
              {nowLabel ? `${nowLabel} ` : ""}
              {nowText}
            </span>
            {unit !== undefined && <span className="u">{unit}</span>}
          </>
        )}
      </div>
      <div ref={plotRef} className="plotfit">
        <Overlay
          series={series}
          max={effectiveMax}
          y={yTicks}
          x={xTicks}
          format={tickText}
          grid={axis}
          spine={axis}
          labels={axis}
          widestYLabel={widest}
          // A stack is scaled from ZERO -- stackBands() has no min at all,
          // it divides a running total by `max` -- so the reference rule has
          // to be placed against the same floor. Without this, Overlay fell
          // back to the data's own derived minimum: the dashed mem_total rule
          // landed at the wrong height and the gap above the stack, which is
          // the whole reading ("how much memory is free"), misstated it.
          //
          // Scoped to the stacked case rather than passed unconditionally:
          // effectiveMin also feeds linePath() for the non-stacked panels,
          // where auto-scaling off the data's floor is deliberate -- a
          // temperature series between 44 and 47 degrees must not be drawn
          // as a flat line pinned to the bottom of a 0-47 box.
          filled={filled}
          min={stacked ? 0 : min}
          width={plotWidth}
          height={height}
          highlight={highlight}
          stacked={stacked}
          legend={legend}
          fmt={read}
          reference={reference}
          mirrored={mirrored}
          label={`${title} over time`}
          cursor={cursor}
          onCursorChange={onCursorChange}
          markers={markers}
          pinned={pinFraction}
          onMarkerChange={
            givenEvents === undefined ? undefined : onMarkerChange
          }
          onPress={givenEvents === undefined ? undefined : onPress}
          pressable={pin !== null || near.length > 0}
        />
      </div>
      {givenEvents !== undefined && (
        <EventStrip
          at={hovered ? at : null}
          near={near}
          pinnedAt={pin?.from ?? null}
          pinned={pinned}
          span={span}
          marked={markers.length > 0}
          onClose={unpin}
        />
      )}
      {notice && <p className="note">{notice}</p>}
      {/* Under the chart, inside the panel. The `unavailable` branch above
          returns before reaching this, which is the point: a meter beneath
          "Not collected" would state a reading for a panel that has none. */}
      {footer !== undefined && <div className="foot">{footer}</div>}
    </section>
  );
}
