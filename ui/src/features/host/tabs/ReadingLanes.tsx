// The Overview's four readings as lanes over one time axis.
//
// Side by side as cards, each reading had its own small axis, and whether the
// CPU rose when the disk filled was a comparison by eye across the page.
// Stacked, one x is one moment in all four, and an event is one line through
// all of them: the likely cause standing in the picture it explains.
import { useId, useRef, useState, type PointerEvent } from "react";
import type { Range } from "../../../lib/range";
import { groupMarkers } from "../../../ui/charts/Chart";
import {
  fractionAt,
  indexAt,
  timeAt,
  useSharedCursor,
} from "../../../ui/charts/cursor";
import { timeLabel, timeTicks } from "../../../ui/charts/ticks";
import { useMeasuredWidth } from "../../../ui/charts/useMeasuredWidth";
import {
  CpuCell,
  DiskCell,
  MemoryCell,
  TrafficCell,
  type HostRow,
} from "../../fleet/hostColumns";
import type { EventItem } from "../packageRuns";

/** The least a marker's label is printed in; shorter, it is an ellipsis. */
const LABEL_MIN_PX = 90;
/** Room per time label. */
const TICK_PX = 90;

/** Where a fraction of the window lies in a lane's plot: Sparkline draws
 * inside a 2px inset, and a line beside the peak it marks reads as wrong. */
const xOf = (fraction: number) => `calc(2px + ${fraction} * (100% - 4px))`;

/** The events worth a line through the readings: what went wrong, and what
 * was changed on the machine. The rest is in the Events card. */
function marksReadings(item: EventItem): boolean {
  return item.event.severity !== "info" || item.event.type === "package";
}

/** Which side of its line each label has room on. It runs right up to the
 * next line, or left where the window ends first; with neither, no label. */
function placeLabels<T extends { fraction: number }>(
  markers: readonly T[],
  width: number,
): (T & { side: "left" | "right" | null; room: number })[] {
  // How far the labels so far reach.
  let taken = 0;
  return markers.map((marker, i) => {
    const x = marker.fraction * width;
    const right = (markers[i + 1]?.fraction ?? 1) * width - x - 8;
    const left = x - taken - 8;
    const side =
      right >= LABEL_MIN_PX ? "right" : left >= LABEL_MIN_PX ? "left" : null;
    taken = side === "right" ? x + right : x;
    return { ...marker, side, room: side === "right" ? right : left };
  });
}

export function ReadingLanes({
  row,
  range,
  items = [],
  now,
  title = "Readings now",
  id,
  live = true,
}: {
  row: HostRow;
  range: Range;
  items?: readonly EventItem[];
  /** The page's clock; see ReadingProps. */
  now?: Date;
  /** The heading while no moment is pointed at. */
  title?: string;
  /** For the aria-controls of what opened the lanes. */
  id?: string;
  /** Print the host's current CPU rather than the series' last bucket (see
   * CpuCell's `current`). Off under a fleet row, whose own CPU cell prints
   * the last bucket: the lane and the row must not disagree. */
  live?: boolean;
}) {
  const cursorId = useId();
  const shared = useSharedCursor();
  const [own, setOwn] = useState<number | null>(null);
  const layer = useRef<HTMLDivElement>(null);
  const { ref, width } = useMeasuredWidth<HTMLDivElement>(900);

  const window = row.window;
  const buckets = Math.max(row.reporting.length, row.rx.length);
  const hovered = shared === null ? own : shared.at;
  // A chart below may be answered over a longer window: outside this one
  // there is nothing to read.
  const cursor = hovered === null ? null : fractionAt(hovered, window);
  const at = cursor === null ? null : hovered;

  const clear = () => (shared === null ? setOwn(null) : shared.clear(cursorId));
  const move = (event: PointerEvent) => {
    const box = layer.current?.getBoundingClientRect();
    if (box === undefined || box.width <= 4) return;
    const fraction = (event.clientX - box.left - 2) / (box.width - 4);
    if (fraction < 0 || fraction > 1) {
      clear();
      return;
    }
    const moment = timeAt(
      Math.round(fraction * (buckets - 1)),
      window,
      buckets,
    );
    if (moment === null) return;
    if (shared === null) setOwn(moment);
    else shared.set(moment, cursorId);
  };

  const from = window === null ? NaN : Date.parse(window.from);
  const to = window === null ? NaN : Date.parse(window.to);
  const ticks = timeTicks(from, to, Math.max(2, Math.floor(width / TICK_PX)));

  const markers = groupMarkers(
    items.filter(marksReadings).flatMap((item) => {
      const ts = Date.parse(item.event.ts);
      // Newer than the last bucket is what just happened, not off the chart.
      const fraction = ts > to ? 1 : fractionAt(ts, window);
      return fraction === null
        ? []
        : [{ fraction, severity: item.event.severity, label: item.short }];
    }),
    width,
  );
  const labelled = placeLabels(markers, width);

  const shownIndex = indexAt(at, window, buckets);
  const lane = { row, range, layout: "lane" as const, at, now };
  return (
    <section
      id={id}
      className="lanes"
      aria-label="Readings"
      onPointerMove={move}
      onPointerLeave={clear}
      onPointerCancel={clear}
    >
      <h3 className="lanes-title">
        {at === null || shownIndex === null
          ? title
          : `Readings at ${timeLabel(new Date(at), to - from)}`}
      </h3>
      <CpuCell {...lane} current={live} />
      <MemoryCell {...lane} />
      <DiskCell {...lane} />
      <TrafficCell {...lane} />
      <div className="lanes-axis" ref={ref} aria-hidden="true">
        {ticks.map((tick, i) =>
          tick.label === null ? null : (
            <span key={i} style={{ left: xOf(tick.fraction) }}>
              {tick.label}
            </span>
          ),
        )}
      </div>
      {/* Over the plots. Hidden from a screen reader, which gets the same
          events as a list in the Events card. */}
      <div className="lanes-layer" ref={layer} aria-hidden="true">
        {labelled.map((marker, i) => (
          <div
            key={i}
            className={`lanes-mark ${marker.severity}`}
            style={{ left: xOf(marker.fraction) }}
          >
            {marker.side !== null && (
              <span className={marker.side} style={{ maxWidth: marker.room }}>
                {marker.label}
              </span>
            )}
          </div>
        ))}
        {cursor !== null && (
          <div className="lanes-cursor" style={{ left: xOf(cursor) }} />
        )}
      </div>
    </section>
  );
}
