import { describe, expect, it } from "vitest";
import type { MetricsResponse } from "../../../lib/api";
import { ALL_SPECS } from "../chartSpecs";
import { resolveSpec } from "./resolveSpec";

const at = Date.parse("2026-08-10T00:00:00Z");

function memory(): MetricsResponse {
  return {
    family: "host",
    tier: "raw",
    step_s: 60,
    window: { from: "2026-08-10T00:00:00Z", to: "2026-08-10T00:01:00Z" },
    requested_window: {
      from: "2026-08-10T00:00:00Z",
      to: "2026-08-10T00:01:00Z",
    },
    warnings: [],
    key_columns: [],
    columns: ["mem_used", "mem_free", "mem_total"],
    series: [
      {
        key: {},
        points: [
          [at, 1, 3, 4],
          [at + 60_000, 1, 3, 4],
        ],
      },
    ],
    truncated: false,
  };
}

// The chart's marks are memoised on the band array's identity, so a page
// re-render over the same answer must hand back the same array -- a fresh
// one rebuilt every path on the tab each poll.
describe("resolveSpec's bands", () => {
  const spec = ALL_SPECS.find((s) => s.slug === "host-memory")!;

  it("are the same array for the same answer", () => {
    const res = memory();
    const first = resolveSpec(spec, { host: res }).series;
    expect(first.length).toBeGreaterThan(0);
    expect(resolveSpec(spec, { host: res }).series).toBe(first);
  });

  it("are rebuilt for a new answer", () => {
    const first = resolveSpec(spec, { host: memory() }).series;
    const next = resolveSpec(spec, { host: memory() }).series;
    expect(next).not.toBe(first);
    expect(next).toEqual(first);
  });
});
