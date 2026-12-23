import { SEVERITY_CLASS, type FillSeverity } from "./Meter";

/**
 * How full a filesystem is, as one continuous bar with a tick where the hub
 * starts to warn.
 *
 * The severity is the caller's to give and is never derived from the
 * percentage: the hub warns on a filesystem only when it is full AND little
 * is left, so a 7 TB array at 90% stays neutral here. The tick is the hub's
 * own number, and there is none until the catalogue has brought it.
 */
export function UsageBar({
  pct,
  severity = "ok",
  warnAt = null,
  label,
}: {
  pct: number;
  severity?: FillSeverity;
  /** The percentage the hub warns from, or null while it is unknown. */
  warnAt?: number | null;
  /** Names the meter. Omitted where the figure beside the bar is already
   * named and the bar would only repeat it. */
  label?: string;
}) {
  const filled = Math.max(0, Math.min(100, pct));
  const semantics =
    label === undefined
      ? { "aria-hidden": true as const }
      : {
          role: "meter",
          "aria-valuemin": 0,
          "aria-valuemax": 100,
          "aria-valuenow": Math.round(filled),
          "aria-label": label,
        };
  return (
    <span className={`usagebar ${SEVERITY_CLASS[severity]}`} {...semantics}>
      <i style={{ width: `${filled}%` }} />
      {warnAt !== null && <b style={{ left: `${warnAt}%` }} />}
    </span>
  );
}
