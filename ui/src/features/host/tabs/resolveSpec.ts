// Everything a view of one spec needs, read off the page's families.
//
// A module of its own because two views draw a spec -- the panel (Graphs)
// and the ledger row (Ledger) -- and each imports the other's neighbour.
import type { MetricsResponse } from "../../../lib/api";
import { peak } from "../../../ui/charts/scale";
import type { Band } from "../../../ui/charts/ChartPanel";
import {
  REFERENCE_HEADROOM,
  bandsFor,
  ceilingOf,
  missingReason,
  noCeilingReason,
  sourcesFor,
  type PanelSpec,
} from "../chartSpecs";
import type { GraphsProps } from "./Graphs";

/**
 * The bands, the scale and the reason a spec cannot be drawn. Shared by the
 * panel and the ledger row, so a series reads the same in both.
 */
export function resolveSpec(spec: PanelSpec, sources: GraphsProps) {
  const res = sources[spec.source] ?? null;
  // Only the families this spec's bases actually name. Handing bandsFor the
  // whole props object would work and would also let a spec quietly read a
  // family it never declared, which is the sort of thing that goes unnoticed
  // until a panel draws on a page that does not fetch it.
  const extra: Partial<Record<PanelSpec["source"], MetricsResponse | null>> =
    {};
  for (const source of sourcesFor(spec)) {
    extra[source] = sources[source] ?? null;
  }

  // The mean as the line, the bucket's peak as a pale envelope under it, so
  // the line means one thing everywhere. bandsFor only builds an envelope for
  // the specs that can carry one.
  const series = cachedBands(spec, res, extra);

  // A ceiling the DATA carries -- memory's mem_total -- and the dashed rule
  // marking it. Without it a stack scales to its own running total and every
  // host draws as full. Load's rule is the host's thread count instead, from
  // the host record.
  const threads =
    spec.threadsRule && sources.threads ? sources.threads : undefined;
  const reference =
    threads ?? (res && spec.ceiling ? ceilingOf(spec.ceiling(res)) : undefined);
  // Headroom above the rule so it reads as a limit rather than as the top
  // border of the plot. A thread count is a rule the data may cross, so the
  // scale is whichever is higher: a load of 40 on an 8-thread host must not
  // be cut off at 8.
  const max =
    threads !== undefined
      ? Math.max(threads, peak(series, spec.stacked, spec.mirrored)) *
        REFERENCE_HEADROOM
      : reference !== undefined
        ? reference * REFERENCE_HEADROOM
        : (spec.max ?? undefined);

  // An empty band list has two causes -- this tier does not carry the
  // columns, or nothing has been fetched yet -- and a spec that declares a
  // ceiling and cannot find one is a third. None of them is "the host
  // reported nothing", so the view says which one it is.
  const noCeiling =
    series.length > 0 &&
    res !== null &&
    spec.ceiling !== undefined &&
    reference === undefined
      ? noCeilingReason(spec)
      : undefined;
  // Keyed off the PRIMARY response alone: a cross-source panel whose foreign
  // family has not arrived still has its own bands to draw.
  //
  // An absent family is two different facts: the tab's first answer has not
  // arrived (loading), or it arrived without this family -- the hub did not
  // answer for it. Neither is "the host collected nothing", and the first is
  // not a failure at all.
  const loading =
    series.length === 0 && res === null && sources.pending === true;
  const unavailable =
    series.length > 0
      ? noCeiling
      : res === null
        ? loading
          ? LOADING
          : "No data has been read for this family yet."
        : missingReason(spec, res, extra);

  return {
    res,
    series,
    reference,
    max,
    noCeiling,
    unavailable,
    loading,
  };
}

// bandsFor's answer per response object and spec. A page re-renders on every
// poll -- inventories every minute, the series only once a bucket has passed
// -- and a fresh band array each time defeats the chart's memoised marks, so
// every path on the tab was rebuilt for data that had not changed. The
// responses are immutable once parsed, so identity is the whole key: a new
// answer is a new object and misses. Keyed by the response first so a
// superseded one, and every entry under it, goes with it. This is a cache
// rather than a useMemo because the ledger and drive rows resolve their
// specs in a loop.
const NO_RESPONSE = {};
const bandCache = new WeakMap<
  object,
  WeakMap<PanelSpec, { extras: (MetricsResponse | null)[]; series: Band[] }>
>();

function cachedBands(
  spec: PanelSpec,
  res: MetricsResponse | null,
  extra: Partial<Record<PanelSpec["source"], MetricsResponse | null>>,
): Band[] {
  const extras = Object.values(extra) as (MetricsResponse | null)[];
  let bySpec = bandCache.get(res ?? NO_RESPONSE);
  if (bySpec === undefined) {
    bySpec = new WeakMap();
    bandCache.set(res ?? NO_RESPONSE, bySpec);
  }
  const hit = bySpec.get(spec);
  if (
    hit !== undefined &&
    hit.extras.length === extras.length &&
    hit.extras.every((r, i) => r === extras[i])
  ) {
    return hit.series;
  }
  const series = bandsFor(spec, res, { withPeakBand: true, extra });
  bySpec.set(spec, { extras, series });
  return series;
}

/** What an empty family says while it is still being asked for. */
export const LOADING = "Asking the hub for this window.";
