import { afterEach, describe, expect, it, vi } from "vitest";
import {
  POLL_MAX_MS,
  POLL_MS,
  pollMsFor,
  seriesWhenDue,
  type HeldSeries,
} from "./poll";
import { rangeStepMs } from "./range";

describe("seriesWhenDue", () => {
  afterEach(() => vi.useRealTimers());

  const step = rangeStepMs("24h");

  it("holds the answer until its buckets can have moved", async () => {
    vi.useFakeTimers({ now: 0 });
    const held: HeldSeries<object> = { current: null };
    const fetch = vi.fn(async () => ({}));

    const first = await seriesWhenDue(held, "a", step, fetch);
    vi.setSystemTime(4 * POLL_MS);
    // The same object, not an equal one: the charts' memos key on identity.
    expect(await seriesWhenDue(held, "a", step, fetch)).toBe(first);
    expect(fetch).toHaveBeenCalledTimes(1);

    // The fifth tick, a few ms early: due all the same.
    vi.setSystemTime(pollMsFor(step) - 30);
    expect(await seriesWhenDue(held, "a", step, fetch)).not.toBe(first);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("asks every tick when the bucket is no wider than one", async () => {
    vi.useFakeTimers({ now: 0 });
    const held: HeldSeries<string> = { current: null };
    const fetch = vi.fn(async () => "a");
    await seriesWhenDue(held, "a", rangeStepMs("1h"), fetch);
    vi.setSystemTime(POLL_MS - 4);
    await seriesWhenDue(held, "a", rangeStepMs("1h"), fetch);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("never serves a held answer to another key", async () => {
    vi.useFakeTimers({ now: 0 });
    const held: HeldSeries<string> = { current: null };
    await seriesWhenDue(held, "a", step, async () => "a");
    expect(await seriesWhenDue(held, "b", step, async () => "b")).toBe("b");
  });

  it("leaves the next run due when a fetch fails", async () => {
    vi.useFakeTimers({ now: 0 });
    const held: HeldSeries<string> = { current: null };
    await expect(
      seriesWhenDue(held, "a", step, async () => {
        throw new Error("down");
      }),
    ).rejects.toThrow("down");
    const fetch = vi.fn(async () => "a");
    await seriesWhenDue(held, "a", step, fetch);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

// The cadence a RANGED fetch runs at. The host record is deliberately not in
// here: "last seen" and the reporting badge are claims about right now, and
// stay on POLL_MS whatever window the charts beside them are drawn over.
//
// Its own file rather than poll.test.tsx, which renders components with fake
// timers -- this is arithmetic and a clock, and renders nothing.
describe("pollMsFor", () => {
  it("never runs faster than the agent reports", () => {
    expect(pollMsFor(1_000)).toBe(POLL_MS);
    expect(pollMsFor(rangeStepMs("1h"))).toBe(POLL_MS);
  });

  it("follows the bucket width between the floor and the ceiling", () => {
    expect(pollMsFor(rangeStepMs("24h"))).toBe(5 * 60_000);
  });

  // The argument for slowing down is waste, not freshness: an hourly bucket
  // does not license an hour of staleness.
  it("caps a coarse range rather than matching its bucket", () => {
    expect(rangeStepMs("7d")).toBe(3_600_000);
    expect(pollMsFor(rangeStepMs("7d"))).toBe(POLL_MAX_MS);
    expect(pollMsFor(rangeStepMs("12mo"))).toBe(POLL_MAX_MS);
  });
});
