import { afterEach, describe, expect, it } from "vitest";
import { noteServerDate, resetClockForTest } from "./clock";
import {
  currentFilesystems,
  heardAgoMs,
  hostStatus,
  isLagging,
  isReporting,
  statedMemory,
} from "./host";
import type { Filesystem } from "./api";

afterEach(resetClockForTest);

const now = new Date("2026-08-11T12:00:00Z");
const ago = (seconds: number) =>
  new Date(now.getTime() - seconds * 1000).toISOString();

describe("statedMemory", () => {
  const usable = 33_260_000_000;
  const installed = 32 * 1024 ** 3;

  it("states what is installed", () => {
    expect(statedMemory(installed, usable)).toBe(installed);
    expect(statedMemory(usable, usable)).toBe(usable);
  });

  it("states the usable total for an agent that does not know", () => {
    expect(statedMemory(null, usable)).toBe(usable);
    expect(statedMemory(undefined, usable)).toBe(usable);
  });

  // Less installed than usable cannot be: a wrong figure, not a small one.
  it("does not believe an installed size below the usable total", () => {
    expect(statedMemory(16 * 1024 ** 3, usable)).toBe(usable);
  });

  it("states nothing when neither is known", () => {
    expect(statedMemory(null, null)).toBeNull();
    expect(statedMemory(installed, null)).toBe(installed);
  });
});

describe("hostStatus", () => {
  it("is online inside three scrape intervals", () => {
    expect(hostStatus({ last_seen: ago(179) }, now)).toEqual({
      severity: "ok",
      label: "online",
    });
  });

  // 3x the 60s scrape interval, matching the alerting rule the spec states.
  // Anything else here would let the fleet list call a host down while the
  // engine still considers it up.
  it("is offline past three scrape intervals", () => {
    expect(hostStatus({ last_seen: ago(181) }, now).severity).toBe("critical");
  });

  // Never seen is a different sentence from gone quiet -- right after
  // creation it is the expected state -- but it is just as absent.
  it("distinguishes never seen from offline, without calling it healthy", () => {
    const status = hostStatus({ last_seen: null }, now);

    expect(status.label).toBe("never seen");
    expect(status.severity).toBe("critical");
  });

  // An unparseable timestamp yields NaN, and NaN > threshold is false: the
  // host would have read as online on the strength of a value nobody could
  // read.
  it("does not call a host with an unreadable timestamp online", () => {
    expect(hostStatus({ last_seen: "not a date" }, now).severity).toBe(
      "critical",
    );
  });

  // last_seen is the agent's clock, received_at the hub's: an agent 5 min
  // slow is still talking, and only received_at says so.
  it("judges on the hub's received_at when it is there", () => {
    expect(
      hostStatus({ last_seen: ago(300), received_at: ago(10) }, now).severity,
    ).toBe("ok");
  });

  it("answers the reporting tile's question with the same rule", () => {
    expect(isReporting({ last_seen: ago(10) }, now)).toBe(true);
    expect(isReporting({ last_seen: ago(600) }, now)).toBe(false);
  });

  it("calls a host that is not always on off, neither healthy nor critical", () => {
    const host = { last_seen: ago(181), intermittent: true };

    expect(hostStatus(host, now)).toEqual({ severity: "off", label: "off" });
    expect(isReporting(host, now)).toBe(false);
  });

  it("changes nothing else about a flagged host", () => {
    expect(
      hostStatus({ last_seen: ago(179), intermittent: true }, now).severity,
    ).toBe("ok");
    expect(isReporting({ last_seen: ago(179), intermittent: true }, now)).toBe(
      true,
    );
    // Not set up yet, rather than switched off.
    expect(hostStatus({ last_seen: null, intermittent: true }, now)).toEqual({
      severity: "critical",
      label: "never seen",
    });
    expect(
      hostStatus({ last_seen: ago(181), intermittent: false }, now),
    ).toEqual({ severity: "critical", label: "offline" });
  });
});

describe("isLagging", () => {
  // Two intervals: the page polls once a minute too, so a healthy host is
  // routinely more than one old.
  it("starts past two scrape intervals, before the host counts as gone", () => {
    expect(isLagging({ last_seen: ago(120) }, now)).toBe(false);
    expect(isLagging({ last_seen: ago(121) }, now)).toBe(true);
    expect(isReporting({ last_seen: ago(121) }, now)).toBe(true);
  });

  it("judges on the hub's clock, and calls a never-seen host behind", () => {
    expect(isLagging({ last_seen: ago(300), received_at: ago(10) }, now)).toBe(
      false,
    );
    expect(isLagging({ last_seen: null }, now)).toBe(true);
  });
});

// `now` and ago() are the hub's time here; the browser runs `skewMs` off it.
describe.each([
  ["fast", 600_000],
  ["slow", -600_000],
])("with a browser clock ten minutes %s", (_name, skewMs) => {
  const browser = (hubMs: number) => new Date(hubMs + skewMs);
  const learnOffset = (hubMs: number) =>
    noteServerDate(new Date(hubMs).toUTCString(), hubMs + skewMs);

  it("judges a host by the hub's clock", () => {
    learnOffset(now.getTime());
    const browserNow = browser(now.getTime());
    const fresh = { last_seen: ago(10), received_at: ago(10) };
    const gone = { last_seen: ago(181), received_at: ago(181) };

    expect(hostStatus(fresh, browserNow).label).toBe("online");
    expect(isReporting(fresh, browserNow)).toBe(true);
    expect(heardAgoMs(fresh, browserNow)).toBe(10_000);
    expect(isLagging(fresh, browserNow)).toBe(false);
    expect(hostStatus(gone, browserNow).label).toBe("offline");
  });

  // The hub has been unreachable since the last good poll, so the pages keep
  // judging by that poll's time: the host was online when last heard about.
  it("keeps the last poll's verdict for a now taken at that poll", () => {
    const polledAt = now.getTime() - 4 * 60_000;
    learnOffset(polledAt);
    const host = { last_seen: ago(250), received_at: ago(250) };

    expect(hostStatus(host, browser(polledAt)).label).toBe("online");
    expect(hostStatus(host, browser(now.getTime())).label).toBe("offline");
  });
});

// reportsSporadically's tests moved to the hub with the rule itself --
// TestSporadicNeedsEnoughHistoryAndMoreThanOneMiss in
// internal/hub/conditions/rules_test.go covers the same three guards, and the
// SQL that trims the window's edges is covered by
// TestIntegrationScanFindsASporadicHost.
//
// Deleted rather than kept against a shim: this counted missing buckets over
// whatever range the reader had picked, so the badge was a fact about the
// range as much as about the host. The hub counts over a fixed window.

describe("currentFilesystems", () => {
  const mount = (label: string, ts: string | null): Filesystem => ({
    id: 1,
    label,
    mountpoint: `/mnt/${label}`,
    device_id: null,
    ts,
    total: 100,
    used: 90,
    free: 10,
  });

  // The bug this rule exists for. `filesystems` is never pruned, so a mount
  // the agent has stopped naming keeps its row and its last bytes forever --
  // and the fleet's Disk cell picks the FULLEST mount, so one frozen at 94 %
  // does not merely linger, it wins the cell.
  it("drops a mount that stopped reporting while its host kept talking", () => {
    const kept = currentFilesystems({
      last_seen: ago(30),
      filesystems: [mount("live", ago(30)), mount("retired", ago(86_400))],
    });

    expect(kept?.map((fs) => fs.label)).toEqual(["live"]);
  });

  // The other half, and the whole point of the gauge: a machine switched off
  // for the weekend has not retired anything. Every mount's reading is simply
  // the last one anybody took, which for a disk is still true.
  it("keeps every mount when the whole host is silent", () => {
    const kept = currentFilesystems({
      last_seen: ago(3 * 86_400),
      filesystems: [
        mount("pool", ago(3 * 86_400)),
        mount("root", ago(3 * 86_400 + 30)),
      ],
    });

    expect(kept?.map((fs) => fs.label)).toEqual(["pool", "root"]);
  });

  // Against the HOST'S OWN last_seen, never the wall clock: an agent with a
  // skewed clock must not lose its inventory to a fact about its NTP config.
  it("dates a mount against its host rather than against now", () => {
    const kept = currentFilesystems({
      // Both stamps are hours ahead of the test clock, and consistent with
      // each other.
      last_seen: ago(0 - 7200),
      filesystems: [mount("pool", ago(0 - 7200))],
    });

    expect(kept?.map((fs) => fs.label)).toEqual(["pool"]);
  });

  // DriveIsCurrent's rule in the hub, for the same reason: with no reference
  // point the honest answer is the reading netra holds.
  it("keeps a mount whose reading has no timestamp", () => {
    expect(
      currentFilesystems({
        last_seen: ago(30),
        filesystems: [mount("pool", null)],
      })?.map((fs) => fs.label),
    ).toEqual(["pool"]);

    expect(
      currentFilesystems({
        last_seen: null,
        filesystems: [mount("pool", ago(1))],
      })?.map((fs) => fs.label),
    ).toEqual(["pool"]);
  });

  // null and [] are different facts. null is an older hub that does not send
  // the gauge, and every caller falls back to its window-derived reading; []
  // is a host that has been asked and reports no mounts.
  it("tells an unasked host from one with no mounts", () => {
    expect(currentFilesystems({ last_seen: ago(30) })).toBeNull();
    expect(currentFilesystems({ last_seen: ago(30), filesystems: [] })).toEqual(
      [],
    );
  });
});
