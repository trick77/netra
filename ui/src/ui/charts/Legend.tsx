// The series of a chart by name, each with its reading: the latest one, or
// the hovered bucket's while the crosshair is on the chart.
//
// A legend is as many lines as its series need, so it holds them all where a
// panel's header, one line, does not. Only the figures change under the
// pointer: each stands in a slot as wide as the widest its series has.
import { useMemo } from "react";
import type { OverlaySeries } from "./Overlay";
import { reading, widestReading, type Format } from "./reading";

export interface LegendProps {
  series: readonly OverlaySeries[];
  /** The bucket under the crosshair, or null for the latest. */
  index: number | null;
  fmt?: Format;
}

export function Legend({ series, index, fmt }: LegendProps) {
  const widest = useMemo(
    () =>
      series.map((s) => ({
        value: widestReading(s.values, fmt),
        // A bucket without one prints nothing, not "no reading".
        peak: widestReading(s.band?.filter((v) => v !== null) ?? [], fmt),
      })),
    [series, fmt],
  );
  const at = (values: readonly (number | null)[] | undefined) =>
    (index === null ? values?.at(-1) : values?.[index]) ?? null;

  return (
    <div className="legend">
      {series.map((s, i) => {
        const v = at(s.values);
        const p = at(s.band);
        const slots = widest[i]!;
        return (
          <span key={s.name}>
            <i style={{ background: s.color }} />
            {s.name}{" "}
            <b
              className={v === null ? "slot none" : "slot"}
              data-widest={slots.value}
            >
              {reading(v, fmt)}
            </b>
            {slots.peak !== "" && (
              <small className="slot" data-widest={`peak ${slots.peak}`}>
                {p !== null && p !== v && ` peak ${reading(p, fmt)}`}
              </small>
            )}
          </span>
        );
      })}
    </div>
  );
}
