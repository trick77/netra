import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { UsageBar } from "./UsageBar";

describe("UsageBar", () => {
  // The severity is the caller's: a full bar is not a verdict.
  it("stays neutral at any height until it is given a severity", () => {
    const { container, rerender } = render(<UsageBar pct={99} />);
    expect(container.querySelector(".usagebar")).toHaveClass("st-ok");

    rerender(<UsageBar pct={99} severity="critical" />);
    expect(container.querySelector(".usagebar")).toHaveClass("st-crit");
  });

  it("marks where the hub warns, and nothing while that is unknown", () => {
    const { container, rerender } = render(<UsageBar pct={40} />);
    expect(container.querySelector("b")).toBeNull();

    rerender(<UsageBar pct={40} warnAt={85} />);
    expect(container.querySelector<HTMLElement>("b")?.style.left).toBe("85%");
  });

  it("is a meter where it is named, and decoration where it is not", () => {
    const { container, rerender } = render(
      <UsageBar pct={120} label="/var/log" />,
    );
    const meter = screen.getByRole("meter", { name: "/var/log" });
    // Never past its own end.
    expect(meter).toHaveAttribute("aria-valuenow", "100");

    rerender(<UsageBar pct={40} />);
    expect(screen.queryByRole("meter")).toBeNull();
    expect(container.querySelector(".usagebar")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
  });
});
