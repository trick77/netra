import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  ChartButton,
  Expandable,
  ExpandRow,
  ExpandScope,
  ExpandSlot,
  PressRow,
} from "./Expandable";

const answered = {
  from: "2026-08-28T00:00:00Z",
  to: "2026-08-29T00:00:00Z",
};

function Trend({
  title,
  values = [1, 2, 3],
  ...rest
}: {
  title: string;
  values?: number[];
  min?: number;
  max?: number;
  fmt?: (n: number | null) => string;
  about?: string;
}) {
  return (
    <Expandable
      title={title}
      series={[{ name: "busy", color: "var(--s1)", values }]}
      window={answered}
      {...rest}
    >
      <i>spark</i>
    </Expandable>
  );
}

/** Two rows of tiles, each with its slot under it. */
function Rows({
  rows = ["a", "b"],
  values,
}: {
  rows?: string[];
  values?: number[];
}) {
  return (
    <ExpandScope>
      {rows.map((row) => (
        <ExpandRow key={row} rowKey={row}>
          <section data-testid={row}>
            <Trend title={`CPU ${row}`} values={values} />
            <Trend title={`Memory ${row}`} values={values} />
            <ExpandSlot as="div" />
          </section>
        </ExpandRow>
      ))}
    </ExpandScope>
  );
}

const button = (title: string) =>
  screen.getByRole("button", { name: `Expand ${title}` });
const figure = (title: string) => screen.queryByRole("group", { name: title });
const linePath = (title: string) =>
  figure(title)!.querySelector("svg.spark path[stroke]")!.getAttribute("d");

describe("Expandable", () => {
  it("opens the figure in its own row's slot, and closes on a second click", async () => {
    render(<Rows />);
    expect(button("CPU a")).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector(".xp-block")).toBeNull();

    await userEvent.click(button("CPU a"));

    expect(button("CPU a")).toHaveAttribute("aria-expanded", "true");
    const slot = screen.getByTestId("a").querySelector(".xp-block")!;
    expect(slot).toContainElement(figure("CPU a"));
    expect(button("CPU a")).toHaveAttribute(
      "aria-controls",
      figure("CPU a")!.id,
    );
    expect(document.querySelectorAll(".xp-block")).toHaveLength(1);

    await userEvent.click(button("CPU a"));

    expect(button("CPU a")).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector(".xp-block")).toBeNull();
  });

  it("replaces the open chart, in the same row and in another", async () => {
    render(<Rows />);
    await userEvent.click(button("CPU a"));

    await userEvent.click(button("Memory a"));
    expect(figure("CPU a")).toBeNull();
    expect(figure("Memory a")).toBeInTheDocument();

    await userEvent.click(button("CPU b"));
    expect(figure("Memory a")).toBeNull();
    expect(screen.getByTestId("b")).toContainElement(figure("CPU b"));
    expect(screen.getAllByRole("button", { expanded: true })).toHaveLength(1);
  });

  it("closes on Escape and keeps the focus on the button", async () => {
    render(<Rows />);
    await userEvent.click(button("CPU a"));

    await userEvent.keyboard("{Escape}");

    expect(figure("CPU a")).toBeNull();
    expect(button("CPU a")).toHaveFocus();

    // Closed, Escape is not a toggle.
    await userEvent.keyboard("{Escape}");
    expect(figure("CPU a")).toBeNull();
  });

  it("closes on Escape inside the figure and hands the focus back", async () => {
    render(<Rows />);
    await userEvent.click(button("CPU a"));
    // The button down and no click, as at the start of a text selection.
    await userEvent.pointer({
      keys: "[MouseLeft>]",
      target: within(figure("CPU a")!).getByText("CPU a"),
    });
    expect(figure("CPU a")).toHaveFocus();

    await userEvent.keyboard("{Escape}");

    expect(figure("CPU a")).toBeNull();
    expect(button("CPU a")).toHaveFocus();
  });

  it("toggles from the keyboard", async () => {
    render(<Rows />);
    await userEvent.tab();
    expect(button("CPU a")).toHaveFocus();

    await userEvent.keyboard("{Enter}");
    expect(figure("CPU a")).toBeInTheDocument();

    await userEvent.keyboard(" ");
    expect(figure("CPU a")).toBeNull();
  });

  it("redraws the open figure from the props of the next render", async () => {
    const { rerender } = render(<Rows values={[1, 2, 3]} />);
    await userEvent.click(button("CPU a"));
    const before = linePath("CPU a");
    expect(before).toBeTruthy();

    rerender(<Rows values={[9, 4, 7]} />);

    expect(linePath("CPU a")).not.toBe(before);
    const stats = within(figure("CPU a")!).getAllByRole("cell");
    // At cursor, latest, min, max, mean.
    expect(stats.map((td) => td.textContent)).toEqual([
      "–",
      "7",
      "4",
      "9",
      "6.7",
    ]);
  });

  it("scales to the given floor and ceiling, or from zero to the peak", async () => {
    const { rerender } = render(<Trend title="CPU" values={[10, 20]} />);
    await userEvent.click(button("CPU"));
    const own = linePath("CPU");

    rerender(<Trend title="CPU" values={[10, 20]} min={0} max={20} />);
    expect(linePath("CPU")).toBe(own);

    rerender(<Trend title="CPU" values={[10, 20]} min={0} max={100} />);
    expect(linePath("CPU")).not.toBe(own);
  });

  it("is closed when its row leaves and returns", async () => {
    const { rerender } = render(<Rows />);
    await userEvent.click(button("CPU a"));

    rerender(<Rows rows={["b"]} />);
    expect(document.querySelector(".xp-block")).toBeNull();
    rerender(<Rows />);

    expect(button("CPU a")).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector(".xp-block")).toBeNull();
  });

  it("closes when the chart leaves a row that stays", async () => {
    const row = (withChart: boolean) => (
      <ExpandScope>
        <ExpandRow rowKey="a">
          {withChart && (
            <Expandable id="cpu" title="CPU" series={[]}>
              <i>spark</i>
            </Expandable>
          )}
          <ExpandSlot as="div" />
        </ExpandRow>
      </ExpandScope>
    );
    const { rerender } = render(row(true));
    await userEvent.click(button("CPU"));
    expect(figure("CPU")).toBeInTheDocument();

    rerender(row(false));
    expect(document.querySelector(".xp-block")).toBeNull();
    rerender(row(true));

    expect(button("CPU")).toHaveAttribute("aria-expanded", "false");
  });

  it("opens inline after the button with no row above it", async () => {
    render(<Trend title="CPU" fmt={(n) => `${n}%`} />);

    await userEvent.click(button("CPU"));

    expect(button("CPU").nextElementSibling).toBe(figure("CPU"));
    expect(within(figure("CPU")!).getAllByText("3%").length).toBeGreaterThan(0);

    await userEvent.click(button("CPU"));
    expect(figure("CPU")).toBeNull();
  });

  it("closes on a press anywhere in the opened area, and opens again", async () => {
    render(<Rows />);
    const grounds = [
      () => within(figure("CPU a")!).getByText("CPU a"),
      () => figure("CPU a")!.querySelector("svg.spark")!,
      () => within(figure("CPU a")!).getByText("Latest"),
      () => figure("CPU a")!,
      // The slot's padding, outside the figure.
      () => document.querySelector(".xp-block")!,
    ];
    for (const ground of grounds) {
      await userEvent.click(button("CPU a"));
      expect(figure("CPU a")).toBeInTheDocument();

      await userEvent.click(ground());

      expect(figure("CPU a")).toBeNull();
      expect(button("CPU a")).toHaveFocus();
    }
  });

  it("closes on a press with no row above it", async () => {
    render(<Trend title="CPU" />);
    await userEvent.click(button("CPU"));
    await userEvent.click(within(figure("CPU")!).getByText("Latest"));
    expect(figure("CPU")).toBeNull();
  });

  it("leaves the open figure of another scope alone", async () => {
    render(
      <>
        <Rows rows={["a"]} />
        <Rows rows={["b"]} />
      </>,
    );
    await userEvent.click(button("CPU a"));
    await userEvent.click(button("CPU b"));

    await userEvent.click(within(figure("CPU a")!).getByText("Latest"));

    expect(figure("CPU a")).toBeNull();
    expect(figure("CPU b")).toBeInTheDocument();
  });

  it("stays open for a press on its (i) and what that says", async () => {
    render(<Trend title="CPU" about="Time spent busy." />);
    await userEvent.click(button("CPU"));
    await userEvent.click(screen.getByRole("button", { name: "About CPU" }));
    await userEvent.click(screen.getByRole("tooltip"));
    expect(figure("CPU")).toBeInTheDocument();
  });

  it("stays open for a press that ends a text selection", async () => {
    render(<Rows />);
    await userEvent.click(button("CPU a"));
    const latest = within(figure("CPU a")!).getByText("Latest");

    window.getSelection()!.selectAllChildren(latest);
    fireEvent.click(latest);
    expect(figure("CPU a")).toBeInTheDocument();

    window.getSelection()!.removeAllRanges();
    fireEvent.click(latest);
    expect(figure("CPU a")).toBeNull();
  });

  it("explains the chart beside the figure's title, where told how", async () => {
    const { rerender } = render(<Trend title="CPU" about="Time spent busy." />);
    expect(screen.queryByRole("button", { name: "About CPU" })).toBeNull();

    await userEvent.click(button("CPU"));
    const tip = within(figure("CPU")!).getByRole("button", {
      name: "About CPU",
    });
    await userEvent.click(tip);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Time spent busy.");

    // Escape closes the tip first, the figure second.
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(figure("CPU")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(figure("CPU")).toBeNull();
    expect(button("CPU")).toHaveFocus();

    rerender(<Trend title="CPU" />);
    await userEvent.click(button("CPU"));
    expect(within(figure("CPU")!).queryByRole("button")).toBeNull();
  });
});

describe("PressRow", () => {
  /** A table of one row, a cell per chart between a name and a link. */
  function Pressed({ charts }: { charts: string[] }) {
    return (
      <ExpandScope>
        <table>
          <tbody>
            <ExpandRow rowKey="a">
              <PressRow data-testid="row">
                <td>eth0</td>
                {charts.map((title) => (
                  <td key={title}>
                    <span>{title} now</span>
                    <Trend title={title} />
                  </td>
                ))}
                <td>
                  <a href="#eth0">details</a>
                  <button type="button">Mute</button>
                </td>
              </PressRow>
              <ExpandSlot as="tr" colSpan={charts.length + 2} />
            </ExpandRow>
          </tbody>
        </table>
      </ExpandScope>
    );
  }

  it("opens the row's one chart from any cell, and closes it again", async () => {
    render(<Pressed charts={["Rate"]} />);

    await userEvent.click(screen.getByText("eth0"));
    expect(figure("Rate")).toBeInTheDocument();
    expect(button("Rate")).toHaveFocus();

    await userEvent.click(screen.getByText("Rate now"));
    expect(figure("Rate")).toBeNull();
  });

  it("closes on Escape after a press beside the chart", async () => {
    render(<Pressed charts={["Rate"]} />);
    await userEvent.click(screen.getByText("eth0"));

    await userEvent.keyboard("{Escape}");

    expect(figure("Rate")).toBeNull();
    expect(button("Rate")).toHaveFocus();
  });

  it("opens the chart of the pressed cell where the row has several", async () => {
    render(<Pressed charts={["CPU", "Memory"]} />);

    await userEvent.click(screen.getByText("Memory now"));
    expect(figure("Memory")).toBeInTheDocument();

    // No chart in this cell, and two it could mean.
    await userEvent.click(screen.getByText("eth0"));
    expect(figure("Memory")).toBeInTheDocument();
    expect(figure("CPU")).toBeNull();

    await userEvent.click(screen.getByText("CPU now"));
    expect(figure("Memory")).toBeNull();
    expect(figure("CPU")).toBeInTheDocument();
  });

  it("toggles once for a press on the chart itself", async () => {
    render(<Pressed charts={["Rate"]} />);
    await userEvent.click(within(button("Rate")).getByText("spark"));
    expect(figure("Rate")).toBeInTheDocument();
    await userEvent.click(within(button("Rate")).getByText("spark"));
    expect(figure("Rate")).toBeNull();
  });

  it("leaves a link and a button their own press", async () => {
    render(<Pressed charts={["Rate"]} />);
    await userEvent.click(screen.getByRole("link", { name: "details" }));
    await userEvent.click(screen.getByRole("button", { name: "Mute" }));
    expect(figure("Rate")).toBeNull();
  });

  // The press reaches the row too, through the portal, and closing twice
  // would open it again.
  it("closes once for a press in the figure or the cell around it", async () => {
    render(<Pressed charts={["Rate"]} />);
    await userEvent.click(screen.getByText("eth0"));
    await userEvent.click(within(figure("Rate")!).getByText("Latest"));
    expect(figure("Rate")).toBeNull();
    expect(button("Rate")).toHaveFocus();

    await userEvent.click(screen.getByText("eth0"));
    await userEvent.click(document.querySelector(".xp-row > td")!);
    expect(figure("Rate")).toBeNull();
    expect(button("Rate")).toHaveFocus();
  });

  it("does not take the end of a text selection for a press", () => {
    render(<Pressed charts={["Rate"]} />);
    const name = screen.getByText("eth0");
    window.getSelection()!.selectAllChildren(name);
    fireEvent.click(name);
    expect(figure("Rate")).toBeNull();

    window.getSelection()!.removeAllRanges();
    fireEvent.click(name);
    expect(figure("Rate")).toBeInTheDocument();
  });

  it("is no control of its own, and no target without a chart", () => {
    const { rerender } = render(<Pressed charts={["Rate"]} />);
    const row = screen.getByTestId("row");
    expect(row).toHaveAttribute("data-press", "row");
    expect(row).not.toHaveAttribute("role");
    expect(row).not.toHaveAttribute("tabindex");

    rerender(<Pressed charts={["CPU", "Memory"]} />);
    expect(row).toHaveAttribute("data-press", "cell");

    rerender(<Pressed charts={[]} />);
    expect(screen.getByTestId("row")).not.toHaveAttribute("data-press");
  });
});

describe("ChartButton", () => {
  it("answers Escape only while expanded", () => {
    let toggles = 0;
    const draw = (expanded: boolean) => (
      <ChartButton
        expanded={expanded}
        onToggle={() => toggles++}
        label="Expand ark"
        className="inline"
      >
        <i>spark</i>
      </ChartButton>
    );
    const { rerender } = render(draw(false));
    const control = screen.getByRole("button", { name: "Expand ark" });
    expect(control).toHaveClass("chartwrap", "as-button", "inline");

    fireEvent.keyDown(control, { key: "Escape" });
    expect(toggles).toBe(0);

    rerender(draw(true));
    fireEvent.keyDown(control, { key: "Escape" });
    expect(toggles).toBe(1);
  });
});
