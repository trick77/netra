// How a panel's header and its legend write a series' reading.
import { widestLabel } from "./plot";

export type Format = ((n: number | null) => string) | undefined;

export function reading(v: number | null, fmt: Format): string {
  if (v === null) return "no reading";
  return fmt ? fmt(v) : String(v);
}

/** The widest of a series' readings: the room to keep for whichever of them
 * the crosshair is on, so that none moves what stands beside it. */
export function widestReading(
  values: readonly (number | null)[],
  fmt: Format,
): string {
  return widestLabel(values.map((v) => reading(v, fmt)));
}
