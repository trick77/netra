import { useRef, useState } from "react";
import {
  Table,
  UNSORTED,
  type SortCycle,
  type TableProps,
} from "../../ui/Table";
import { closeOnPress, focusFirst } from "../../ui/charts/Expandable";
import { AlertMute } from "../host/AlertMute";
import type { Mutes } from "../host/useMutes";
import { FleetEmptyState } from "./fleetEmptyState";
import { SEP } from "../../lib/title";
import { ReadingLanes } from "../host/tabs/ReadingLanes";
import {
  FindingLine,
  OpenHostContext,
  hostColumns,
  byAttention,
  lanesId,
  marksOf,
  useOpenHost,
  type FindingsOf,
  type HostRow,
  type Range,
} from "./hostColumns";

export interface HostTableProps {
  rows: readonly HostRow[];
  range: Range;
  /**
   * How bad the worst thing on this host is -- which hosts to look at. Drawn
   * as the mark beside the hostname, and what puts a host in the first of
   * the two tables.
   *
   * Typed off Table's own prop so the two cannot drift apart while a caller
   * still hands this straight to a column.
   */
  severity?: TableProps<HostRow>["rowSeverity"];
  /** Whether the hub raised `sporadic` on a host -- read off the same
   * conditions `severity` is, so the mark's word and its colour cannot come
   * from two different answers. */
  sporadic?: (row: HostRow) => boolean;
  /** The instant the page is reading itself at -- the same one `severity` was
   * derived against, so a row's mark cannot judge a host still reporting by
   * one clock and its conditions by another. */
  now?: Date;
  /** True when this list is empty because something is filtering it rather
   * than because the hub has no hosts -- see FleetEmptyState. */
  filtered?: boolean;
  /** Each host's findings, printed as rows under the host's own. */
  findings?: FindingsOf;
  /** The fleet's mutes. Without them no finding offers one. */
  mutes?: Mutes;
  /** The host whose reading lanes are open, and the setter for it. Without
   * the setter the list keeps its own. */
  openHost?: string | null;
  onOpenHost?: (id: string | null) => void;
}

/**
 * The rendering of the fleet list. It owns layout and nothing else: every
 * cell comes from hostColumns(), so a column added there is a column the
 * fleet shows.
 *
 * Hosts with something wrong come first, in a table of their own, each with
 * its findings as full rows beneath it: exactly the hosts with a mark beside
 * the name (markOf reads hostMark), critical before warning in the order the
 * card view uses (byAttention). A fleet with nothing wrong is one table with
 * no split at all.
 *
 * One host at a time is open, over both tables: its four readings as lanes
 * under its row and its findings.
 *
 * Rows are keyed by host id rather than by position. The page above sorts
 * and filters this list, and two hosts in different sites may share a
 * hostname; with index keys React would reuse a row's DOM for a different
 * host, carrying one host's chart state onto another's data.
 */
export function HostTable({
  rows,
  range,
  severity,
  sporadic,
  now,
  filtered = false,
  findings,
  mutes,
  openHost,
  onOpenHost,
}: HostTableProps) {
  // One list in two tables: a click on either header orders both.
  const sort = useState<SortCycle>(UNSORTED);
  const host = useOpenHost(openHost, onOpenHost);
  const opener = useRef<HTMLElement>(null);
  const onPress = (button: HTMLElement) => {
    opener.current = button;
  };
  if (rows.length === 0) {
    // An empty <table> renders as a bare header rail, which reads as a
    // loading glitch rather than as "this hub has no hosts yet".
    return <FleetEmptyState filtered={filtered} />;
  }

  const markFor = marksOf(rows, severity, sporadic, now);
  const flagged = rows.filter((row) => markFor(row) !== null);
  const healthy = rows.filter((row) => markFor(row) === null);
  // eslint-disable-next-line react-hooks/purity -- ages are shown against the clock at render; a test passes now
  const at = now ?? new Date();

  /** Closes the open host from inside its rows, the focus back on a chart. */
  const close = (id: string, inside: HTMLElement, options?: FocusOptions) => {
    const charts = [
      ...(inside
        .closest("table")
        ?.querySelectorAll<HTMLElement>(`[aria-controls="${lanesId(id)}"]`) ??
        []),
    ];
    // The button that opened the host first, if it is still one of its own.
    focusFirst(
      [...charts.filter((chart) => chart === opener.current), ...charts],
      options,
    );
    host.toggle(id);
  };
  /** The ground of an open host's rows, its findings' and its lanes'. */
  const groundOf = (row: HostRow) => {
    const id = String(row.id);
    return host.open === id
      ? closeOnPress((ground) => close(id, ground, { preventScroll: true }))
      : undefined;
  };

  const lanesOf = (row: HostRow) => {
    const id = String(row.id);
    if (host.open !== id) return [];
    return [
      {
        key: "lanes",
        content: (
          // Focusable by a click, so Escape still reaches it after the reader
          // has selected text in the lanes; not a Tab stop.
          <div
            className="hostlanes"
            tabIndex={-1}
            onKeyDown={(event) => {
              if (event.key === "Escape") close(id, event.currentTarget);
            }}
            {...groundOf(row)}
          >
            <ReadingLanes
              id={lanesId(id)}
              row={row}
              range={range}
              now={now}
              title={`Readings${SEP}${row.hostname}`}
              live={false}
            />
          </div>
        ),
      },
    ];
  };

  return (
    <OpenHostContext value={{ ...host, onPress }}>
      {flagged.length > 0 && (
        <Table
          className="hosttable flagged"
          sharedSort={sort}
          columns={hostColumns(
            range,
            severity,
            sporadic,
            now,
            "Needs attention",
          )}
          rows={byAttention(flagged, markFor)}
          rowKey={(row) => row.id}
          rowDetails={(row) => [
            ...(findings?.(row) ?? []).map((finding) => ({
              key: finding.kind,
              content: (
                <div className="attn-row" {...groundOf(row)}>
                  <FindingLine row={row} finding={finding} now={at} />
                  {finding.mute !== undefined && mutes !== undefined && (
                    <AlertMute
                      hostId={row.id}
                      target={finding.mute}
                      mutes={mutes}
                    />
                  )}
                </div>
              ),
            })),
            ...lanesOf(row),
          ]}
        />
      )}
      {healthy.length > 0 && (
        <Table
          className="hosttable"
          sharedSort={sort}
          columns={hostColumns(
            range,
            severity,
            sporadic,
            now,
            flagged.length > 0 ? "Healthy" : "Host",
          )}
          rows={healthy}
          rowKey={(row) => row.id}
          rowDetails={lanesOf}
        />
      )}
    </OpenHostContext>
  );
}
