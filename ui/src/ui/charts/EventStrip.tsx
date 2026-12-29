// The events of a lead chart in words, under its plot.
//
// One line that is always there, so that pointing at the chart moves nothing:
// the event nearest the pointer, or a hint. Pinned, it opens in place into
// the list of every event near the pinned moment, in full.
import { EventGlyph } from "../EventGlyph";
import { SEVERITY_RANK } from "./Chart";
import type { TimedEvent } from "./cursor";
import { timeLabel } from "./ticks";

/** The events within `reach` ms of a moment. */
export function eventsNear(
  events: readonly TimedEvent[],
  at: number,
  reach: number,
): TimedEvent[] {
  return events.filter((e) => Math.abs(e.at - at) <= reach);
}

/** The event closest to a moment, the more severe of two equally close. */
export function nearestEvent(
  near: readonly TimedEvent[],
  at: number,
): TimedEvent | null {
  let best: TimedEvent | null = null;
  for (const e of near) {
    if (best === null) {
      best = e;
      continue;
    }
    const closer = Math.abs(best.at - at) - Math.abs(e.at - at);
    if (closer > 0 || (closer === 0 && worse(e, best) > 0)) best = e;
  }
  return best;
}

const worse = (a: TimedEvent, b: TimedEvent) =>
  SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];

export interface EventStripProps {
  /** Where the pointer is in this panel, epoch ms, and the events near it. */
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

  const nearest = at === null ? null : nearestEvent(near, at);
  return (
    <div className="evstrip">
      {nearest === null ? (
        <div className="line">
          <span className="cut">
            {marked
              ? "Point at a marker for its event, press to pin it"
              : "No events to show"}
          </span>
        </div>
      ) : (
        <div className="line">
          <span>{label(nearest.at)}</span>
          <EventGlyph severity={nearest.severity} />
          <span className="cut text">{nearest.label}</span>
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
