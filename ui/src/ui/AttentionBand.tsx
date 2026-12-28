import type { ReactNode } from "react";
import type { FillSeverity } from "./Meter";
import type { Severity } from "./Badge";
import { SeverityMark } from "./SeverityMark";
import { ABSENT, relative } from "../lib/format";

// What is wrong, said once, at the top of the thing it is wrong with.
//
// The host page, the fleet's host list and the fleet's container list all
// draw a finding with AttentionLine: the fleet and the host page disagreed
// about one host once already (#92), and two renderings of one vocabulary is
// how that happens.
//
// The band is PROSE. One line per problem, each a sentence naming the thing
// and what is wrong with it, with the figure and the age behind it. That is
// deliberate and it is the reason this is not a table: a list of different
// problems has no column that means the same thing twice.

/** Worst first. `ok` is not a condition and `neutral` is not a severity
 * anything reaches this band at. */
export const ATTENTION_SEVERITIES: readonly FillSeverity[] = [
  "critical",
  "warning",
];

export interface AttentionRow {
  /**
   * `Severity`, not `FillSeverity`: callers derive these from vocabularies
   * that include `neutral` (a paused container, a host nobody can currently
   * see) and should not have to narrow before handing them over. Only the two
   * in ATTENTION_SEVERITIES are drawn -- a neutral row is not a thing to act
   * on, and a band that listed it would be answering a question nobody asked.
   */
  severity: Severity;
  /** The sentence. A node, so a caller can link the thing it names without
   * this component knowing what kind of thing that is. */
  what: ReactNode;
  /** The figure behind the sentence, printed quieter: "3.1 GB left". */
  detail?: string;
  /**
   * When this became true, or null where nothing can say.
   *
   * Null is common and honest: several container states are derived from the
   * current row and have no memory of when they first became true, so they
   * print no clause at all rather than a plausible instant. Naming a made-up
   * onset is worse than naming none -- "for 5 m" beside something that has
   * been wrong for a week is a sentence a reader acts on.
   */
  since?: string | null;
  /**
   * `since` is a FLOOR rather than a moment: the walk back through the series
   * hit the end of what is retained, so the row says "for over 7 d" instead
   * of naming a bucket where nothing happened.
   */
  sinceAtLeast?: boolean;
  /** Drawn after the line, e.g. a host page's mute for the alert. The band
   * knows nothing of what it does. */
  action?: ReactNode;
}

/** "for 6 h", or "for over 7 d" when the onset is only a floor. */
export function sinceClause(row: AttentionRow, now: Date): string {
  if (row.since === null || row.since === undefined) return "";
  const age = relative(row.since, now);
  if (age === ABSENT) return "";
  const span = age.replace(/ ago$/, "");
  return row.sinceAtLeast === true ? `for over ${span}` : `for ${span}`;
}

/**
 * One finding as a line: the severity mark, what is wrong, and behind it the
 * figure and how long. The mark carries the severity word as its accessible
 * name, so the line needs no "Critical" heading over it.
 */
export function AttentionLine({ row, now }: { row: AttentionRow; now: Date }) {
  const quiet = [row.detail ?? "", sinceClause(row, now)]
    .filter((part) => part !== "")
    .join(", ");
  return (
    <span className="attn-line">
      {/* A finding drawn here is never "ok"; anything that is not critical
          takes the warning mark rather than none. */}
      <SeverityMark
        kind={row.severity === "critical" ? "critical" : "warning"}
      />
      <span className="what">
        {row.what}
        {quiet === "" ? null : (
          <>
            {" "}
            <span className="since">{quiet}</span>
          </>
        )}
      </span>
    </span>
  );
}

export interface AttentionBandProps {
  rows: readonly AttentionRow[];
  /** The clock the onset clauses are measured against, so a test can pin it. */
  now?: Date;
  /**
   * The most rows to draw per severity, and what to say about the rest.
   *
   * A host has a bounded number of things wrong with it; a FLEET does not, and
   * one lossy host can put dozens of container rows in here. That is exactly
   * the unbounded per-item band conditions.ts deleted for hosts, so a caller
   * spanning many subjects passes a cap and an overflow line -- and the
   * overflow must be a LINK, because the failure of the band that was removed
   * was "+30 more hosts" with nothing to click.
   */
  cap?: number;
  /** Renders the overflow line for a severity that was capped. */
  overflow?: (severity: FillSeverity, hidden: number) => ReactNode;
}

export function AttentionBand({
  rows,
  // eslint-disable-next-line react-hooks/purity -- ages are shown against the clock at render; a test passes now
  now = new Date(),
  cap,
  overflow,
}: AttentionBandProps) {
  // Nothing wrong renders nothing at all. A permanently visible "all clear"
  // box in the best position on the page is a box people stop reading, which
  // is the rule AttentionCounts and Overview both already follow.
  //
  // Judged on what will actually be DRAWN, not on how many rows arrived: a
  // caller handing over none but neutral ones -- a fleet whose only unusual
  // containers are paused, which is an ordinary Tuesday -- would otherwise get
  // an empty bordered box with nothing in it.
  if (!rows.some((row) => ATTENTION_SEVERITIES.includes(row.severity as never)))
    return null;

  return (
    <section className="attn" aria-label="Needs attention">
      <ul className="attn-list">
        {ATTENTION_SEVERITIES.flatMap((severity) => {
          // Stable partition, so the caller's written order survives inside
          // each severity -- which for a container list is the ranked order
          // the rest of the app already sorts states by.
          const all = rows.filter((row) => row.severity === severity);
          const shown = cap === undefined ? all : all.slice(0, cap);
          const hidden = all.length - shown.length;
          return [
            ...shown.map((row, index) => (
              <li className="attn-row" key={`${severity}-${index}`}>
                <AttentionLine row={row} now={now} />
                {row.action}
              </li>
            )),
            hidden > 0 && overflow !== undefined ? (
              <li className="attn-row attn-more" key={`${severity}-more`}>
                <span className="what">{overflow(severity, hidden)}</span>
              </li>
            ) : null,
          ];
        })}
      </ul>
    </section>
  );
}
