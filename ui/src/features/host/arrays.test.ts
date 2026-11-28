import { describe, expect, it } from "vitest";
import type { MdArray } from "../../lib/api";
import {
  arrayStatus,
  arraysByDrive,
  emptySlots,
  etaClock,
  etaText,
  memberDrive,
  memberKind,
  mentionDetail,
  mismatchesCurrent,
  needsMention,
  noRedundancy,
  spareWaiting,
  syncing,
} from "./arrays";

function mdArray(over: Partial<MdArray> = {}): MdArray {
  return {
    name: "md2",
    level: "raid1",
    raid_disks: 2,
    degraded: 0,
    state: "clean",
    sync_action: "idle",
    progress: null,
    speed_bps: null,
    eta_s: null,
    mismatch_cnt: null,
    members: [
      { device: "sdc1", state: "in_sync", slot: 0 },
      { device: "sdd1", state: "in_sync", slot: 1 },
    ],
    ts: "2026-11-28T13:00:00Z",
    stale: false,
    ...over,
  };
}

describe("md arrays", () => {
  it("counts a check, a repair or a rebuild as work, not idle or frozen", () => {
    for (const a of ["check", "repair", "resync", "recover"])
      expect(syncing({ sync_action: a })).toBe(true);
    for (const a of ["idle", "frozen", ""])
      expect(syncing({ sync_action: a })).toBe(false);
  });

  it("finds the drive under a member", () => {
    expect(memberDrive("sdd1")).toBe("sdd");
    expect(memberDrive("sdf")).toBe("sdf");
    expect(memberDrive("nvme0n1p2")).toBe("nvme0n1");
    expect(memberDrive("nvme0n1")).toBe("nvme0n1");
    expect(memberDrive("mmcblk0p1")).toBe("mmcblk0");
    expect(memberDrive("vdb3")).toBe("vdb");
    expect(memberDrive("dm-0")).toBe("dm-0");
  });

  it("lists the arrays each drive serves, once each", () => {
    const got = arraysByDrive([
      mdArray({ name: "md0", members: [{ device: "sdc2", state: "in_sync" }] }),
      mdArray(),
    ]);
    expect(got.get("sdc")).toEqual(["md0", "md2"]);
    expect(got.get("sdd")).toEqual(["md2"]);
  });

  it("leads with one status word, worst reading first", () => {
    const label = (over: Partial<MdArray>) => arrayStatus(mdArray(over));
    expect(label({})).toEqual({ label: "healthy", severity: "ok" });
    expect(label({ sync_action: "check" })).toEqual({
      label: "checking",
      severity: "neutral",
    });
    expect(label({ sync_action: "resync" }).label).toBe("resyncing");
    expect(label({ sync_action: "frozen" }).label).toBe("sync paused");
    expect(label({ sync_action: "weird" }).label).toBe("weird");
    // Degraded and fixing itself: yellow, nobody has to act.
    expect(label({ degraded: 1, sync_action: "recover" })).toEqual({
      label: "rebuilding",
      severity: "warning",
    });
    // Degraded and nothing fixing it: red.
    expect(label({ degraded: 1 })).toEqual({
      label: "degraded",
      severity: "critical",
    });
    expect(label({ degraded: 1, sync_action: "frozen" }).label).toBe(
      "degraded",
    );
    // A check or resync on a degraded array puts nothing back.
    expect(label({ degraded: 1, sync_action: "check" }).label).toBe("degraded");
    expect(label({ degraded: 1, sync_action: "resync" }).label).toBe(
      "degraded",
    );
    // A quiet host: a healthy array has nothing to say, a degraded one stays red.
    expect(label({ stale: true }).label).toBe("no report");
    expect(label({ degraded: 1, stale: true })).toEqual({
      label: "degraded",
      severity: "critical",
    });
    expect(
      label({ degraded: 1, sync_action: "recover", stale: true }).label,
    ).toBe("degraded");
  });

  it("names each member's part and the slots nobody holds", () => {
    const a = mdArray({
      raid_disks: 3,
      degraded: 1,
      sync_action: "recover",
      members: [
        { device: "sda1", state: "in_sync", slot: 0 },
        { device: "sdb1", state: "faulty" },
        { device: "sdc1", state: "spare", slot: 1 },
        { device: "sdd1", state: "spare" },
        { device: "sde1", state: "blocked", slot: 2 },
        { device: "sdf1", state: "in_sync,write_mostly", slot: 2 },
      ],
    });
    expect(a.members.map((m) => memberKind(m, a))).toEqual([
      "ok",
      "faulty",
      "rebuilding",
      "spare",
      // An error state is shown as sysfs spells it, never as rebuilding.
      "other",
      "ok",
    ]);
    // A slotted spare during a check is not being written onto.
    const checking = { ...a, sync_action: "check" };
    expect(memberKind(a.members[2]!, checking)).toBe("spare");
    expect(spareWaiting(checking)).toBe(true);
    expect(spareWaiting(a)).toBe(false);
    expect(memberKind({ device: "x", state: "in_sync,faulty" }, a)).toBe(
      "faulty",
    );
    expect(
      memberKind({ device: "x", state: "blocked", slot: 0 }, mdArray()),
    ).toBe("other");
    expect(emptySlots(a)).toEqual([]);
    expect(
      emptySlots(
        mdArray({
          degraded: 1,
          members: [{ device: "sdc1", state: "in_sync", slot: 0 }],
        }),
      ),
    ).toEqual([1]);
  });

  it("knows when a degraded array cannot lose another disk", () => {
    expect(noRedundancy(mdArray())).toBe(false);
    expect(noRedundancy(mdArray({ degraded: 1 }))).toBe(true);
    expect(noRedundancy(mdArray({ raid_disks: 3, degraded: 1 }))).toBe(false);
    expect(noRedundancy(mdArray({ level: "raid5", degraded: 1 }))).toBe(true);
    expect(noRedundancy(mdArray({ level: "raid6", degraded: 1 }))).toBe(false);
    expect(noRedundancy(mdArray({ level: "raid6", degraded: 2 }))).toBe(true);
    expect(noRedundancy(mdArray({ level: "raid10", degraded: 1 }))).toBe(true);
  });

  it("trusts a mismatch count only from a check or an idle array", () => {
    expect(mismatchesCurrent(mdArray())).toBe(true);
    expect(mismatchesCurrent(mdArray({ sync_action: "check" }))).toBe(true);
    expect(mismatchesCurrent(mdArray({ sync_action: "repair" }))).toBe(true);
    expect(mismatchesCurrent(mdArray({ sync_action: "recover" }))).toBe(false);
    expect(mismatchesCurrent(mdArray({ stale: true }))).toBe(false);
  });

  it("says when a sync ends on the clock, from the reading's time", () => {
    const now = new Date("2026-11-28T13:05:00Z");
    expect(
      etaClock({ ts: "2026-11-28T13:00:00Z", eta_s: 3600 }, now, "UTC"),
    ).toBe("14:00");
    expect(
      etaClock({ ts: "2026-11-28T13:00:00Z", eta_s: 14 * 3600 }, now, "UTC"),
    ).toBe("Sun 03:00");
    // Past six days a weekday names the wrong week: the date instead.
    expect(
      etaClock({ ts: "2026-11-28T13:00:00Z", eta_s: 9 * 86_400 }, now, "UTC"),
    ).toBe("7 Dec 13:00");
    expect(etaClock({ ts: "2026-11-28T13:00:00Z", eta_s: null }, now)).toBe(
      null,
    );
  });

  it("says the time left in hours and minutes", () => {
    expect(etaText(30)).toBe("< 1 min");
    expect(etaText(12 * 60)).toBe("12 min");
    expect(etaText(2 * 3600)).toBe("2 h");
    expect(etaText(6318)).toBe("1 h 45 min");
  });

  it("tells the Overview which arrays to name, and what to add", () => {
    expect(needsMention(mdArray())).toBe(false);
    expect(needsMention(mdArray({ sync_action: "check" }))).toBe(true);
    expect(needsMention(mdArray({ degraded: 1 }))).toBe(true);
    expect(needsMention(mdArray({ degraded: 1, stale: true }))).toBe(true);
    expect(needsMention(mdArray({ sync_action: "check", stale: true }))).toBe(
      false,
    );
    expect(
      mentionDetail(
        mdArray({ sync_action: "check", progress: 0.896, eta_s: 6318 }),
      ),
    ).toBe("89.6 %, 1 h 45 min left");
    expect(mentionDetail(mdArray({ sync_action: "resync" }))).toBe("");
    expect(mentionDetail(mdArray({ degraded: 1 }))).toBe("no rebuild running");
    expect(
      mentionDetail(
        mdArray({ degraded: 1, sync_action: "check", progress: 0.5 }),
      ),
    ).toBe("no rebuild running, check 50.0 %");
    expect(
      mentionDetail(
        mdArray({
          degraded: 1,
          sync_action: "recover",
          progress: 0.5,
          eta_s: 600,
        }),
      ),
    ).toBe("50.0 %, 10 min left");
    expect(
      mentionDetail(
        mdArray({
          degraded: 1,
          members: [
            { device: "sdc1", state: "in_sync", slot: 0 },
            { device: "sdd1", state: "spare" },
          ],
        }),
      ),
    ).toBe("rebuild not started");
    expect(
      mentionDetail(
        mdArray({ degraded: 1, stale: true, ts: "2026-11-28T13:00:00Z" }),
        new Date("2026-11-28T16:00:00Z"),
      ),
    ).toBe("last reported 3 h ago");
  });
});
