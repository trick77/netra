import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { Legend } from "./Legend";

const series = [
  {
    name: "used",
    color: "var(--s1)",
    values: [5, 100000, null, 7],
    band: [5, 200000, null, 9],
  },
  { name: "cached", color: "var(--s2)", values: [1, 2, 3, 4] },
];

function show(index: number | null) {
  const { container } = render(<Legend series={series} index={index} />);
  return {
    entries: [...container.querySelectorAll(".legend > span")],
    slots: [...container.querySelectorAll<HTMLElement>(".slot")],
  };
}

describe("Legend", () => {
  it("states each series' latest reading, or the bucket's under the crosshair", () => {
    const text = (index: number | null) =>
      show(index).entries.map((e) => e.textContent);
    expect(text(null)).toEqual(["used 7 peak 9", "cached 4"]);
    expect(text(1)).toEqual(["used 100000 peak 200000", "cached 2"]);
    // A peak that is the reading itself says nothing more
    expect(text(0)).toEqual(["used 5", "cached 1"]);
  });

  it("says a gap has no reading, quietly", () => {
    const { entries, slots } = show(2);
    expect(entries[0]).toHaveTextContent("used no reading");
    expect(slots[0]).toHaveClass("none");
    expect(slots.at(-1)).not.toHaveClass("none");
  });

  it("keeps each figure the room of the widest its series has", () => {
    const widths = (index: number | null) =>
      show(index).slots.map((s) => s.dataset.widest);
    expect(widths(null)).toEqual(["no reading", "peak 200000", "1"]);
    expect(widths(0)).toEqual(widths(null));
    expect(widths(1)).toEqual(widths(null));
  });
});
