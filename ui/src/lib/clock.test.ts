import { afterEach, describe, expect, it } from "vitest";
import { clockOffsetMs, noteServerDate, resetClockForTest } from "./clock";

const HEADER = "Tue, 11 Aug 2026 12:00:00 GMT";
const hubMs = Date.UTC(2026, 7, 11, 12);

afterEach(resetClockForTest);

describe("clock", () => {
  it("starts at no offset", () => {
    expect(clockOffsetMs()).toBe(0);
  });

  it("is negative for a fast browser and positive for a slow one", () => {
    noteServerDate(HEADER, hubMs + 600_000);
    expect(clockOffsetMs()).toBe(-600_000);

    noteServerDate(HEADER, hubMs - 600_000);
    expect(clockOffsetMs()).toBe(600_000);
  });

  it("keeps the last offset on a missing or unreadable header", () => {
    noteServerDate(HEADER, hubMs - 5_000);

    noteServerDate(null, hubMs);
    noteServerDate("", hubMs);
    noteServerDate("not a date", hubMs);

    expect(clockOffsetMs()).toBe(5_000);
  });
});
