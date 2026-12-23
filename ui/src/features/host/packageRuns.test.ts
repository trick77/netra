import { describe, expect, it } from "vitest";
import type { Event } from "../../lib/api";
import { foldPackageRuns } from "./packageRuns";

const T0 = Date.parse("2026-08-10T06:00:00Z");

let id = 0;
/** An event `minutes` after T0. */
function event(minutes: number, over: Partial<Event> = {}): Event {
  return {
    id: `e:${++id}`,
    host_id: 1,
    hostname: "web-01",
    ts: new Date(T0 + minutes * 60_000).toISOString(),
    type: "package",
    subject: `pkg${id}`,
    detail: { action: "upgrade" },
    severity: "info",
    ...over,
  };
}

describe("foldPackageRuns", () => {
  it("folds one apt run into one line naming the first packages", () => {
    const items = foldPackageRuns([
      event(0, { subject: "libc6" }),
      event(1, { subject: "curl" }),
      event(2, { subject: "openssl" }),
      event(3, { subject: "vim" }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]!.short).toBe("4 packages upgraded");
    expect(items[0]!.text).toBe(
      "4 packages upgraded: vim, openssl, curl and 1 more",
    );
    // Dated by the end of the run.
    expect(items[0]!.event.subject).toBe("vim");
  });

  // The hub writes the first rows of a large run and says how many it left
  // out: a count of the rows alone would understate a dist-upgrade.
  it("counts the packages the hub left out of the log", () => {
    const [item] = foldPackageRuns([
      event(0, { subject: "libc6", detail: { action: "upgrade", more: 40 } }),
      event(0, { subject: "curl" }),
    ]);
    expect(item!.short).toBe("42 packages upgraded");
    expect(item!.text).toMatch(/ and 40 more$/);
  });

  it("does not claim one action for a mixed run", () => {
    const [item] = foldPackageRuns([
      event(0),
      event(1, { detail: { action: "remove" } }),
    ]);
    expect(item!.short).toBe("2 packages changed");
  });

  it("keeps runs more than an hour apart, and leaves a single one alone", () => {
    const items = foldPackageRuns([event(0), event(61)]);
    expect(items).toHaveLength(2);
    expect(items[0]!.text).not.toContain("packages");
  });

  // What happened between two package events is what they are read against.
  it("does not fold across another event, and sorts newest first", () => {
    const items = foldPackageRuns([
      event(0),
      event(2),
      event(1, { type: "unit_failed", subject: "nginx.service" }),
    ]);
    expect(items.map((i) => i.event.type)).toEqual([
      "package",
      "unit_failed",
      "package",
    ]);
  });
});
