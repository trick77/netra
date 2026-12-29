import { describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { fitReadings, HeaderReadings } from "./HeaderReadings";

const HOUR = 3_600_000;
const at = Date.parse("2026-08-10T00:30:00Z");

const cores = Array.from({ length: 11 }, (_, i) => ({
  name: `core ${i}`,
  color: "var(--s1)",
  values: [i, 1000],
}));

function show(props: Partial<Parameters<typeof HeaderReadings>[0]>) {
  render(
    <HeaderReadings
      series={cores}
      index={0}
      at={at}
      span={HOUR}
      room={600}
      live
      {...props}
    />,
  );
  return screen.getByRole("status");
}

describe("HeaderReadings", () => {
  it("says a missing bucket has no reading rather than printing zero", () => {
    const line = show({
      series: [{ name: "busy", color: "var(--s1)", values: [1, null, 3] }],
      index: 1,
    });
    expect(line).toHaveTextContent("busy no reading");
  });

  it("counts the series one line has no room to name", () => {
    const line = show({ total: true });
    expect(line).toHaveTextContent("core 0 0");
    expect(line).not.toHaveTextContent("core 10");
    const named = line.querySelectorAll("i").length;
    expect(line).toHaveTextContent(`${11 - named} more`);
    // The total still counts every series, shown or not: 0 + 1 + ... + 10
    expect(line).toHaveTextContent("total 55");
  });

  it("names the same series whatever the bucket's own values are", () => {
    const first = show({}).querySelectorAll("i").length;
    render(
      <HeaderReadings
        series={cores}
        index={1}
        at={at}
        span={HOUR}
        room={600}
        live={false}
      />,
    );
    expect(
      document.querySelectorAll(".reads")[1]!.querySelectorAll("i"),
    ).toHaveLength(first);
  });

  it("beside a long title says the total alone, or the first series", () => {
    expect(show({ room: 90, total: true })).toHaveTextContent(
      /^\d\d:\d\dtotal 55$/,
    );
    cleanup();
    expect(show({ room: 90 })).toHaveTextContent(/^core 0 010 more$/);
  });

  it("leaves the total out when no series has a reading there", () => {
    const line = show({
      series: [{ name: "a", color: "var(--s1)", values: [null] }],
      total: true,
    });
    expect(line).not.toHaveTextContent("total");
  });
});

describe("fitReadings", () => {
  const widths = Array.from({ length: 4 }, () => ({ plain: 50, peak: 90 }));

  it("gives up the peaks before it gives up a series", () => {
    expect(fitReadings(widths, 360, 40)).toEqual({ shown: 4, peaks: true });
    expect(fitReadings(widths, 359, 40)).toEqual({ shown: 4, peaks: false });
    expect(fitReadings(widths, 199, 40)).toEqual({ shown: 3, peaks: false });
  });
});
