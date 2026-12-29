// One row per in/out pair -- an interface -- on one shared scale.
//
// A stack of six interfaces told them apart by a band edge and a legend; as
// rows, the interface is its name at the start of the line, and a sixth
// interface adds a row rather than two more unlabelled layers. One scale for
// every row, so a quiet link reads as quiet next to a busy one.
import { ABSENT } from "../../../lib/format";
import { latestValue, peakValue } from "../../../lib/metrics";
import { Chart } from "../../../ui/charts/Chart";
import {
  Expandable,
  ExpandRow,
  ExpandScope,
  ExpandSlot,
  PressRow,
} from "../../../ui/charts/Expandable";
import { useMeasuredWidth } from "../../../ui/charts/useMeasuredWidth";
import type { Band } from "../../../ui/charts/ChartPanel";
import type { PanelGroup } from "../chartSpecs";
import type { GraphsProps } from "./Graphs";
import { resolveSpec } from "./resolveSpec";

const ROW_HEIGHT = 44;

/** The tallest thing a band draws: its envelope where it has one. */
export function bandPeak(band: Band | undefined): number {
  if (band === undefined) return 0;
  return (
    peakValue(band.band && band.band.length > 0 ? band.band : band.values) ?? 0
  );
}

/** "eth0 in" -> "eth0": the pair's key, the band's own suffix dropped. */
function pairName(band: Band): string {
  return band.name.replace(/ (in|out)$/, "");
}

export function PairRows({
  group,
  sources,
}: {
  group: PanelGroup;
  sources: GraphsProps;
}) {
  const { ref, width } = useMeasuredWidth<HTMLDivElement>(420);
  return (
    <section className="pairrows" aria-label={group.title}>
      <h3 className="grouphead">
        {group.title} <small>one scale for every row</small>
      </h3>
      {group.specs.map((spec) => {
        const view = resolveSpec(spec, sources);
        const pairs: [Band, Band | undefined][] = [];
        for (let i = 0; i < view.series.length; i += 2)
          pairs.push([view.series[i]!, view.series[i + 1]]);
        if (pairs.length === 0)
          return (
            <p className="note" key={spec.slug}>
              {view.unavailable}
            </p>
          );
        const peak = {
          up: Math.max(...pairs.map(([up]) => bandPeak(up))),
          down: Math.max(...pairs.map(([, down]) => bandPeak(down))),
        };
        // bytes() already names the magnitude, so a byte rate needs only its
        // "/s": "52.9 MB/s", not "52.9 MB B/s".
        const fmt = (v: number | null) => {
          const text = spec.fmt ? spec.fmt(v) : v === null ? ABSENT : String(v);
          if (v === null || spec.unit === undefined) return text;
          return spec.unit === "B/s" ? `${text}/s` : `${text} ${spec.unit}`;
        };
        return (
          <div className="tablewrap" key={spec.slug}>
            <table>
              <thead>
                <tr>
                  <th scope="col">Interface</th>
                  <th scope="col" style={{ textAlign: "right" }}>
                    In
                  </th>
                  <th scope="col" style={{ textAlign: "right" }}>
                    Out
                  </th>
                  <th scope="col" style={{ width: "55%" }}>
                    In above, out below
                  </th>
                </tr>
              </thead>
              <tbody>
                <ExpandScope>
                  {pairs.map(([up, down], i) => {
                    const name = pairName(up);
                    const series = down ? [up, down] : [up];
                    const max = Math.max(peak.up, peak.down);
                    return (
                      <ExpandRow key={name} rowKey={name}>
                        <PressRow>
                          <th scope="row">{name}</th>
                          {/* The latest bucket, a gap included: a link on a
                              host that stopped reporting has no current
                              rate. */}
                          <td style={{ textAlign: "right" }}>
                            {fmt(latestValue(up.values))}
                          </td>
                          <td style={{ textAlign: "right" }}>
                            {fmt(down ? latestValue(down.values) : null)}
                          </td>
                          <td>
                            <div ref={i === 0 ? ref : undefined}>
                              <Expandable
                                title={`${spec.title}: ${name}`}
                                unit={spec.unit}
                                series={series}
                                max={max}
                                fmt={spec.fmt}
                                mirrored
                                mirrorPeak={peak}
                                window={view.res?.window ?? null}
                              >
                                <Chart
                                  series={series}
                                  width={width}
                                  height={ROW_HEIGHT}
                                  max={max}
                                  mark="mirror"
                                  mirrorPeak={peak}
                                  label={`${name} traffic over time`}
                                  gapRule
                                />
                              </Expandable>
                            </div>
                          </td>
                        </PressRow>
                        <ExpandSlot as="tr" colSpan={4} />
                      </ExpandRow>
                    );
                  })}
                </ExpandScope>
              </tbody>
            </table>
          </div>
        );
      })}
    </section>
  );
}
