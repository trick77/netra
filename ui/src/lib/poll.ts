import { useCallback, useEffect, useEffectEvent, useState } from "react";

/**
 * Polls an async function on an interval, and stops while nobody is looking.
 *
 * The pause on document.hidden is the point. A fleet overview open in a
 * background tab for a weekend is a request every minute for two days, per
 * tab, against a hub that is also ingesting from every agent it owns. The
 * work is invisible to whoever left the tab open and indistinguishable, at
 * the hub, from load that matters.
 *
 * A 401 lands in `error` like any other failure, as an ApiError carrying its
 * status: it is a routing decision (the session expired, show the login
 * page) and the caller distinguishes it BY TYPE, never by parsing a message.
 * It is deliberately not thrown -- the poll runs inside a timer callback,
 * where a throw is an unhandled rejection nobody can catch, and the
 * component that would route on it is not on that stack.
 *
 * A failed poll -- deliberately -- LEAVES the last good data in place: a
 * chart that empties itself because one request timed out tells the reader
 * the host stopped reporting, which is a different and far more alarming
 * fact than "the last refresh did not land".
 */
export interface Poll<T> {
  data: T | null;
  error: Error | null;
  loading: boolean;
  refresh: () => void;
}

export function usePoll<T>(
  fn: () => Promise<T>,
  intervalMs: number,
  deps: readonly unknown[] = [],
): Poll<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);

  // The latest fn, without making it a dependency: callers pass an inline
  // arrow, which is a new function every render, and depending on it would
  // restart the interval on every render -- a poll that fires continuously
  // rather than on its interval.
  const fetchLatest = useEffectEvent(() => fn());

  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    // Not cancelled-as-a-ref-on-the-hook: one per effect run, so a run
    // superseded by a dependency change cannot write its late answer over
    // the newer one's. Without it, switching hosts twice quickly leaves the
    // first host's data on the second host's page.
    let cancelled = false;
    // Two runs can be in flight inside ONE effect run: revealing the tab
    // fires an immediate refresh while the interval's request is still
    // outstanding. Without a sequence the slower of the two lands last and
    // writes an older snapshot over a newer one.
    let latest = 0;

    async function run() {
      const seq = ++latest;
      try {
        const next = await fetchLatest();
        if (!cancelled && seq === latest) {
          setData(next);
          setError(null);
        }
      } catch (err) {
        if (cancelled || seq !== latest) return;
        setError(err instanceof Error ? err : new Error(String(err)));
      } finally {
        if (!cancelled && seq === latest) setLoading(false);
      }
    }

    void run();

    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      if (timer === undefined)
        timer = setInterval(() => void run(), intervalMs);
    };
    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };

    // A tab hidden at mount must not start a timer at all, and a tab
    // revealed after an hour refreshes immediately rather than waiting out
    // the interval with stale numbers on screen.
    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        void run();
        start();
      }
    };
    if (!document.hidden) start();
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the caller's deps, spread in
  }, [intervalMs, tick, ...deps]);

  return { data, error, loading, refresh };
}

/** The overview's cadence. The agent reports every 60s, so anything faster
 * asks the hub for numbers that cannot have changed. */
export const POLL_MS = 60_000;

/**
 * The slowest a poll of RANGED data may run: five minutes.
 *
 * The floor is POLL_MS for the reason POLL_MS exists, and this is the
 * ceiling, because the argument for slowing down is about waste and not
 * about freshness -- a 7d chart whose newest bucket is an hour wide still
 * has to catch up with the world sooner than an hour. Five minutes is the
 * next bucket width the tiers use, so a 24h view lands exactly on its own
 * step and everything coarser is capped here.
 */
export const POLL_MAX_MS = 5 * 60_000;

/**
 * How often to refetch a chart drawn over `stepMs`-wide buckets.
 *
 * The picture cannot change faster than its own buckets, so the bucket width
 * is the cadence -- clamped into [POLL_MS, POLL_MAX_MS]. It is for SERIES
 * only: a host's record carries "last seen" and its reporting badge, which
 * are claims about right now and stay on the 60-second tick whatever window
 * the charts are drawn over.
 */
export function pollMsFor(stepMs: number): number {
  return Math.min(POLL_MAX_MS, Math.max(POLL_MS, stepMs));
}

/** A ranged answer held between polls; see seriesWhenDue. */
export interface HeldSeries<T> {
  current: { key: string; at: number; value: T } | null;
}

/**
 * The series a poll draws, asked for again only once its buckets can have
 * moved: the held answer while `key` is unchanged and less than
 * pollMsFor(stepMs) old, a fresh one otherwise.
 *
 * For a poll that carries a ranged family beside a right-now claim (a host's
 * last seen, a listing): the claim keeps the poll's own cadence and the series
 * stop re-sending an unchanged window every minute. Handing back the SAME
 * object is half the point -- the charts' memos hold on identity, so a poll
 * that brought no new series redraws nothing.
 *
 * `key` names everything the answer depends on besides time: the range, the
 * host, the set of hosts asked about. A changed key is never served the held
 * value. Written only once an answer has arrived, so a run that failed leaves
 * the next one due.
 *
 * Due half a poll EARLY: the ticks that ask are POLL_MS apart, give or take a
 * timer's jitter and the latency of whatever the poll awaited first, and an
 * exact threshold let a tick a few ms short of it skip a whole refresh.
 */
export async function seriesWhenDue<T>(
  held: HeldSeries<T>,
  key: string,
  stepMs: number,
  fetch: () => Promise<T>,
): Promise<T> {
  const at = Date.now();
  const last = held.current;
  if (
    last !== null &&
    last.key === key &&
    at - last.at < pollMsFor(stepMs) - POLL_MS / 2
  ) {
    return last.value;
  }
  const value = await fetch();
  held.current = { key, at, value };
  return value;
}
