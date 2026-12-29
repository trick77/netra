import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PollNotice } from "./PollNotice";

const error = new Error("network down");

describe("PollNotice", () => {
  it("draws nothing while the poll is well", () => {
    const { container } = render(
      <PollNotice poll={{ data: null, error: null, refresh: () => {} }} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("offers a retry when there is nothing to show", async () => {
    const refresh = vi.fn();
    render(<PollNotice poll={{ data: null, error, refresh }} />);

    expect(screen.getByRole("alert")).toHaveTextContent("network down");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  // Empty data is still an answer: [] is not "nothing loaded".
  it("says the readings stopped when there is data", () => {
    render(<PollNotice poll={{ data: [], error, refresh: () => {} }} />);

    expect(screen.getByRole("alert")).toHaveTextContent(
      "These readings have stopped refreshing: network down",
    );
    expect(screen.queryByRole("button")).toBeNull();
  });
});
