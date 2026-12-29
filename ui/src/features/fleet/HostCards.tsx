import { useRef } from "react";
import { flushSync } from "react-dom";
import { FleetEmptyState } from "./fleetEmptyState";
import { sortRows } from "../../ui/Table";
import { ExpandRow, focusFirst, PressRow } from "../../ui/charts/Expandable";
import type { MarkKind } from "../../ui/SeverityMark";
import { SEP } from "../../lib/title";
import { ReadingLanes } from "../host/tabs/ReadingLanes";
import {
  byAttention,
  CpuCell,
  DiskCell,
  HostCell,
  MemoryCell,
  OpenHostContext,
  TrafficCell,
  hostColumns,
  lanesId,
  marksOf,
  useOpenHost,
  type FindingsOf,
  type HostRow,
  type Range,
} from "./hostColumns";

/**
 * How the card view orders its hosts. A card grid has no column headers to
 * click, so the order is one control above it; each option reads the same
 * sortValue the table's column sorts on, so "CPU" means the same order in
 * both views.
 */
export type CardSort =
  "status" | "name" | "cpu" | "memory" | "disk" | "traffic";

export const CARD_SORTS: readonly { value: CardSort; label: string }[] = [
  { value: "status", label: "Status" },
  { value: "name", label: "Name" },
  { value: "cpu", label: "CPU" },
  { value: "memory", label: "Memory" },
  { value: "disk", label: "Filesystem" },
  { value: "traffic", label: "Traffic" },
];

export interface HostCardsProps {
  rows: readonly HostRow[];
  range: Range;
  severity?: (row: HostRow) => "warning" | "critical" | null;
  sporadic?: (row: HostRow) => boolean;
  findings?: FindingsOf;
  now?: Date;
  filtered?: boolean;
  sort?: CardSort;
  /** The host whose reading lanes are open, and the setter for it. Without
   * the setter the list keeps its own. */
  openHost?: string | null;
  onOpenHost?: (id: string | null) => void;
}

/**
 * The fleet as one card per host: the second view, beside the table.
 *
 * The card's parts ARE the table's cells -- HostCell, the four readings in
 * their card layout -- so the two views cannot say different
 * things about a host. That was the reason the earlier card grid was
 * removed: it was a second rendering kept in step by hand. A card buys the
 * trends the card's whole width, which is where they become readable; the
 * table stays one click away for comparing a column down the fleet.
 *
 * One card at a time is open: across the whole grid, with the four readings
 * as lanes over one time axis in place of its four trends.
 */
export function HostCards({
  rows,
  range,
  severity,
  sporadic,
  findings,
  now,
  filtered = false,
  sort = "status",
  openHost,
  onOpenHost,
}: HostCardsProps) {
  const host = useOpenHost(openHost, onOpenHost);
  const grid = useRef<HTMLDivElement>(null);
  // Opening and closing each take the pressed button off the page, and the
  // focus would go with it. The card's first visible button takes over:
  // Collapse in an open card, the first chart in a closed one. flushSync,
  // because that button only exists once the change is drawn.
  const toggle = (id: string) => {
    flushSync(() => host.toggle(id));
    focusFirst(
      grid.current?.querySelectorAll<HTMLElement>(
        `[data-host="${id}"] button`,
      ) ?? [],
    );
  };

  if (rows.length === 0) {
    return <FleetEmptyState filtered={filtered} />;
  }

  const markFor = marksOf(rows, severity, sporadic, now);
  const ordered = orderCards(rows, sort, range, markFor, now);

  return (
    <OpenHostContext value={{ open: host.open, toggle }}>
      <div className="hcards" ref={grid}>
        {ordered.map((row) => {
          const mark = markFor(row);
          const id = String(row.id);
          const open = host.open === id;
          return (
            <ExpandRow key={row.id} rowKey={id}>
              <PressRow
                as="article"
                data-host={id}
                className={`hcard${open ? " open" : ""}${mark === null ? "" : ` ${mark}`}`}
                aria-label={row.hostname}
                onClose={open ? () => toggle(id) : undefined}
                // Focusable by a click while open, so Escape still reaches it
                // after the reader has selected text in the lanes.
                tabIndex={open ? -1 : undefined}
                onKeyDown={(event) => {
                  if (open && event.key === "Escape") toggle(id);
                }}
              >
                <header className="hcard-head">
                  <HostCell
                    row={row}
                    worst={severity}
                    sporadic={sporadic}
                    findings={findings}
                    now={now}
                  />
                  {open && (
                    <button
                      type="button"
                      className="btn ghost small"
                      aria-expanded="true"
                      aria-controls={lanesId(id)}
                      onClick={() => toggle(id)}
                    >
                      Collapse
                    </button>
                  )}
                </header>
                {open ? (
                  <ReadingLanes
                    id={lanesId(id)}
                    row={row}
                    range={range}
                    now={now}
                    title={`Readings${SEP}${row.hostname}`}
                    live={false}
                  />
                ) : (
                  <>
                    <CpuCell row={row} range={range} layout="card" now={now} />
                    <MemoryCell
                      row={row}
                      range={range}
                      layout="card"
                      now={now}
                    />
                    <DiskCell row={row} range={range} layout="card" />
                    <TrafficCell
                      row={row}
                      range={range}
                      layout="card"
                      now={now}
                    />
                  </>
                )}
              </PressRow>
            </ExpandRow>
          );
        })}
      </div>
    </OpenHostContext>
  );
}

/**
 * Status first is the default, in the order the table's "Needs attention"
 * group uses (byAttention): critical, then warning, then the rest in the
 * API's order. Every other choice is that column's own sortValue through
 * Table's own sortRows -- names ascending, readings descending, a host with
 * no reading last -- so "CPU" means the same order in both views. `now` is
 * the clock the cards are drawn against: on another one, a host whose card
 * shows a reading could sort as having none.
 */
export function orderCards(
  rows: readonly HostRow[],
  sort: CardSort,
  range: Range,
  mark: (row: HostRow) => MarkKind | null,
  now?: Date,
): readonly HostRow[] {
  if (sort === "status") return byAttention(rows, mark);
  return sortRows(rows, hostColumns(range, undefined, undefined, now), {
    key: sort === "name" ? "host" : sort,
    dir: sort === "name" ? "asc" : "desc",
  });
}
