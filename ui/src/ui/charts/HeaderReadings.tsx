// What a panel says about the bucket under the crosshair, in its header line
// where the current value otherwise stands.
//
// Every series by name, with the swatch carrying its identity and the text in
// ink: the hue is a key into the chart, never the reading itself. A bucket
// with a peak envelope says so beside its mean, and a stack adds its total,
// which no single band states.
import { useMemo } from "react";
import type { ChartSeries } from "./Chart";
import { labelWidth, widestLabel } from "./plot";
import { timeLabel } from "./ticks";

/** Swatch and its margin; the space between two readings. In index.css too. */
const SWATCH = 14;
const GAP = 14;

export interface HeaderReadingsProps {
  series: ChartSeries[];
  index: number;
  /** The moment the bucket stands for, epoch ms. */
  at: number;
  /** The window's length in ms, which decides how a moment is written. */
  span: number;
  fmt?: (n: number | null) => string;
  /** Add the bucket's total: a stack's height is a reading of its own. */
  total?: boolean;
  /** The pixels the header has beside the title. */
  room: number;
  /** Whether the pointer is in this panel: one of the panels sharing a cursor
   * announces its readings, not all of them. */
  live: boolean;
}

/**
 * How much of the readings one line holds: every series with its peak, else
 * every series without, else the first few and a count of the rest.
 *
 * Peaks go before series do: a band nobody names is a larger hole than an
 * envelope the plot still draws. None shown is an answer too, for a line
 * that has only room for less.
 */
export function fitReadings(
  widths: readonly { plain: number; peak: number }[],
  room: number,
  more: number,
): { shown: number; peaks: boolean } {
  const sum = (key: "plain" | "peak") => widths.reduce((n, w) => n + w[key], 0);
  if (sum("peak") <= room) return { shown: widths.length, peaks: true };
  if (sum("plain") <= room) return { shown: widths.length, peaks: false };
  let shown = 0;
  let used = more;
  for (const w of widths) {
    used += w.plain;
    if (used > room) break;
    shown++;
  }
  return { shown, peaks: false };
}

export function HeaderReadings({
  series,
  index,
  at,
  span,
  fmt,
  total = false,
  room,
  live,
}: HeaderReadingsProps) {
  const time = timeLabel(new Date(at), span);

  // Fitted to the widest text each series prints anywhere in the window, not
  // to this bucket's: the series named would otherwise change with the
  // pointer.
  const widths = useMemo(() => {
    const widest = (values: readonly (number | null)[]) =>
      labelWidth(widestLabel(values.map((v) => reading(v, fmt))));
    return series.map((s) => {
      const plain = GAP + SWATCH + labelWidth(`${s.name} `) + widest(s.values);
      return {
        plain,
        peak: s.band ? plain + labelWidth(" peak ") + widest(s.band) : plain,
      };
    });
  }, [series, fmt]);

  const sum = total ? sumAt(series, index) : null;
  const totalWidth = useMemo(() => {
    if (!total) return 0;
    const buckets = series.reduce((n, s) => Math.max(n, s.values.length), 0);
    const sums = Array.from({ length: buckets }, (_, i) => sumAt(series, i));
    return (
      GAP +
      labelWidth("total ") +
      labelWidth(widestLabel(sums.map((v) => reading(v, fmt))))
    );
  }, [series, fmt, total]);

  const { shown: fitting, peaks } = fitReadings(
    widths,
    room - labelWidth(time) - totalWidth,
    GAP + labelWidth(`${series.length} more`),
  );
  // Beside a long title on a phone there may be room for no series at all. A
  // stack then says its total alone; anything else its first series, without
  // the time, which the axis under the crosshair still tells.
  const cramped = fitting === 0 && !total;
  const shown = cramped ? 1 : fitting;

  return (
    <div className="reads" role={live ? "status" : undefined}>
      {!cramped && <span>{time}</span>}
      {series.slice(0, shown).map((s) => {
        const v = s.values[index] ?? null;
        const p = s.band?.[index] ?? null;
        return (
          <span className="r" key={s.name}>
            <i style={{ background: s.color }} />
            {s.name} <b>{reading(v, fmt)}</b>
            {peaks && p !== null && p !== v && (
              <small> peak {reading(p, fmt)}</small>
            )}
          </span>
        );
      })}
      {shown > 0 && shown < series.length && (
        <span className="r">{series.length - shown} more</span>
      )}
      {sum !== null && (
        <span className="r">
          total <b>{reading(sum, fmt)}</b>
        </span>
      )}
    </div>
  );
}

function reading(
  v: number | null,
  fmt: ((n: number | null) => string) | undefined,
): string {
  if (v === null) return "no reading";
  return fmt ? fmt(v) : String(v);
}

function sumAt(series: readonly ChartSeries[], index: number): number | null {
  let sum: number | null = null;
  for (const s of series) {
    const v = s.values[index] ?? null;
    if (v !== null) sum = (sum ?? 0) + v;
  }
  return sum;
}
