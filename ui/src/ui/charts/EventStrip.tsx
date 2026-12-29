// The events of a lead chart in words, under its plot.
//
// One line that is always there, so that pointing at the chart moves nothing:
// the worst event of the marker the pointer is at, or a hint. Pinned, it opens
// in place into the list of every event that marker stands for, in full.
import { EventGlyph } from "../EventGlyph";
import { SEVERITY_RANK } from "./Chart";
import type { TimedEvent } from "./cursor";
import { timeLabel } from "./ticks";

/** The first and last moment a marker stands for, epoch ms. */
export interface Extent {
  from: number;
  to: number;
}

/** The events of a marker, from the current answer: held by its extent, a
 * marker pointed at or pinned cannot keep events a poll has dropped. */
export function eventsIn(
  events: readonly TimedEvent[],
  { from, to }: Extent,
): TimedEvent[] {
  return events.filter((e) => e.at >= from && e.at <= to);
}

/** The worst event, as the marker's glyph is drawn; of several equally bad
 * the one closest to a moment. */
export function worstEvent(
  near: readonly TimedEvent[],
  at: number,
): TimedEvent | null {
  let best: TimedEvent | null = null;
  for (const e of near) {
    if (best === null) {
      best = e;
      continue;
    }
    const by = worse(e, best);
    const closer = Math.abs(e.at - at) < Math.abs(best.at - at);
    if (by > 0 || (by === 0 && closer)) best = e;
  }
  return best;
}

const worse = (a: TimedEvent, b: TimedEvent) =>
  SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];

export interface EventStripProps {
  /** Where the pointer is in this panel, epoch ms, and the events of the
   * marker it is at. */
  at: number | null;
  near: readonly TimedEvent[];
  /** The pinned moment and its events, which take the strip over. */
  pinnedAt: number | null;
  pinned: readonly TimedEvent[];
  /** The window's length in ms, which decides how a moment is written. */
  span: number;
  /** Whether the plot draws any marker to point at. */
  marked: boolean;
  onClose: () => void;
}

export function EventStrip({
  at,
  near,
  pinnedAt,
  pinned,
  span,
  marked,
  onClose,
}: EventStripProps) {
  const label = (ms: number) => timeLabel(new Date(ms), span);

  if (pinnedAt !== null) {
    const rows = [...pinned].sort((a, b) => b.at - a.at || worse(b, a));
    return (
      <div className="evstrip">
        <div className="line">
          <span>
            {rows.length} {rows.length === 1 ? "event" : "events"} near{" "}
            {label(pinnedAt)}
          </span>
          <button type="button" className="close" onClick={onClose}>
            close
          </button>
        </div>
        <ul>
          {rows.map((e, i) => (
            <li key={i}>
              <span>{label(e.at)}</span>
              <EventGlyph severity={e.severity} />
              <span className="evtext">{e.label}</span>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  const worst = at === null ? null : worstEvent(near, at);
  return (
    <div className="evstrip">
      {worst === null ? (
        <div className="line">
          <span className="cut">
            {marked
              ? "Point at a marker for its event, press to pin it"
              : "No events to show"}
          </span>
        </div>
      ) : (
        <div className="line">
          <span>{label(worst.at)}</span>
          <EventGlyph severity={worst.severity} />
          <span className="cut text">{worst.label}</span>
          {near.length > 1 && (
            <span className="count">
              {near.length - 1} more<span> at this point</span>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
