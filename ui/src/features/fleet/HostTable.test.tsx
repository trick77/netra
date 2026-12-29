// HostTable renders ONE column definition (hostColumns, Task 11) and may not
// invent a cell, drop one, or reorder them: the whole point of the shared
// definition is that adding a column there is what puts it on the page.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { HostTable } from "./HostTable";
import { hostColumns, type HostRow } from "./hostColumns";

function makeRow(overrides: Partial<HostRow> = {}): HostRow {
  return {
    id: 1,
    hostname: "web-01",
    window: null,
    // Reporting now, so a fixture host is healthy unless a test says not.
    last_seen: new Date().toISOString(),
    cpu_total: 42,
    mem_used: 4_000_000_000,
    mem_total: 16_000_000_000,
    memory_installed: null,
    uptime_s: 864_000,
    threads: null,
    reporting: [10, 12, 11],
    rx: [1e6, 2e6],
    tx: [5e5, 6e5],
    net_rx_bytes: 1.5e6,
    net_tx_bytes: 5.5e5,
    fullest: { mount: "/data", pct: 88 },
    ...overrides,
  };
}

describe("HostTable", () => {
  it("renders one cell per column, in the column definition's order", () => {
    render(<HostTable rows={[makeRow()]} range="24h" />);

    const headers = screen
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(headers).toEqual(hostColumns("24h").map((c) => c.header));

    const row = screen.getAllByRole("row")[1]!;
    expect(within(row).getAllByRole("cell")).toHaveLength(
      hostColumns("24h").length,
    );
  });

  // Two hosts can share a hostname across sites, and rows are sorted and
  // filtered by the page above -- index keys would make React reuse a row's
  // DOM for a different host, carrying a chart's state onto the wrong one.
  it("keys rows by host id, not by position", () => {
    const { rerender } = render(
      <HostTable
        rows={[makeRow({ id: 1 }), makeRow({ id: 2, hostname: "web-02" })]}
        range="24h"
      />,
    );
    const first = screen.getAllByRole("row")[1]!;

    rerender(
      <HostTable
        rows={[makeRow({ id: 2, hostname: "web-02" }), makeRow({ id: 1 })]}
        range="24h"
      />,
    );

    // Reordering must move the DOM node with it: the node that held web-01
    // is now the second data row, not the first.
    expect(screen.getAllByRole("row")[2]).toBe(first);
  });

  // A host with a mark goes first, in a table of its own, and a fleet with
  // nothing wrong is one table with no split at all.
  it("groups hosts that need attention ahead of healthy ones", () => {
    const { container, rerender } = render(
      <HostTable
        rows={[
          makeRow({ id: 1, hostname: "web-01" }),
          makeRow({ id: 2, hostname: "db-01" }),
        ]}
        range="24h"
        severity={(row) => (row.id === 2 ? "critical" : null)}
      />,
    );

    const heads = () =>
      screen
        .getAllByRole("table")
        .map((t) => within(t).getAllByRole("columnheader")[0]!.textContent);
    expect(heads()).toEqual(["Needs attention", "Healthy"]);
    const names = [...container.querySelectorAll(".host-cell-name")].map(
      (a) => a.textContent,
    );
    expect(names).toEqual(["db-01", "web-01"]);

    rerender(
      <HostTable
        rows={[makeRow({ id: 1 }), makeRow({ id: 2, hostname: "db-01" })]}
        range="24h"
        severity={() => null}
      />,
    );
    expect(heads()).toEqual(["Host"]);
  });

  // Two tables, one list: a header orders the hosts below it too.
  it("sorts both tables from either header", async () => {
    const user = userEvent.setup();
    const host = (id: number, hostname: string, cpu: number) =>
      makeRow({ id, hostname, reporting: [cpu] });
    const { container } = render(
      <HostTable
        rows={[
          host(1, "a-bad", 80),
          host(2, "b-bad", 20),
          host(3, "a-ok", 70),
          host(4, "b-ok", 10),
        ]}
        range="24h"
        severity={(row) => (row.id <= 2 ? "warning" : null)}
      />,
    );
    const names = () =>
      [...container.querySelectorAll(".host-cell-name")].map(
        (a) => a.textContent,
      );
    expect(names()).toEqual(["a-bad", "b-bad", "a-ok", "b-ok"]);

    const [flagged, healthy] = screen.getAllByRole("table");
    await user.click(within(flagged!).getByRole("button", { name: "CPU" }));
    expect(names()).toEqual(["b-bad", "a-bad", "b-ok", "a-ok"]);
    await user.click(within(healthy!).getByRole("button", { name: "CPU" }));
    expect(names()).toEqual(["a-bad", "b-bad", "a-ok", "b-ok"]);
  });

  describe("opening a host", () => {
    const chart = (host: string, reading: string) =>
      screen.getByRole("button", { name: `Readings for ${host}: ${reading}` });
    const chartsOf = (host: string) =>
      screen.getAllByRole("button", {
        name: new RegExp(`^Readings for ${host}: `),
      });
    const lanes = () => screen.queryAllByRole("region", { name: "Readings" });
    /** The hostname of the row the open lanes stand under. */
    const openRow = () =>
      lanes()[0]!
        .closest("tr")!
        .previousElementSibling!.querySelector(".host-cell-name")?.textContent;

    /** Takes the focus into the lanes, as the start of a text selection does:
     * the button goes down and no click follows. */
    const holdInLanes = (user: UserEvent) =>
      user.pointer({
        keys: "[MouseLeft>]",
        target: within(lanes()[0]!).getByRole("heading"),
      });

    const two = [
      makeRow({ id: 1, hostname: "web-01" }),
      makeRow({ id: 2, hostname: "db-01" }),
    ];

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it("draws its four lanes under its row, from what the page has", async () => {
      const fetched = vi.fn();
      vi.stubGlobal("fetch", fetched);
      const user = userEvent.setup();
      render(<HostTable rows={two} range="24h" />);
      expect(lanes()).toHaveLength(0);

      await user.click(chart("web-01", "CPU"));

      expect(lanes()).toHaveLength(1);
      expect(openRow()).toBe("web-01");
      expect(lanes()[0]!.parentElement).toHaveClass("hostlanes");
      expect(lanes()[0]!.querySelectorAll(".lane")).toHaveLength(4);
      expect(within(lanes()[0]!).queryByRole("button")).toBeNull();
      expect(within(lanes()[0]!).getByRole("heading")).toHaveTextContent(
        /Readings.*web-01/,
      );
      expect(chartsOf("web-01")).toHaveLength(4);
      for (const button of chartsOf("web-01")) {
        expect(button).toHaveAttribute("aria-expanded", "true");
        expect(button).toHaveAttribute("aria-controls", lanes()[0]!.id);
      }
      for (const button of chartsOf("db-01")) {
        expect(button).toHaveAttribute("aria-expanded", "false");
      }
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(fetched).not.toHaveBeenCalled();
    });

    // The host's gauge says 42, the series' last bucket 11.
    it("prints the CPU figure of the row above in the lane", async () => {
      const user = userEvent.setup();
      render(<HostTable rows={two} range="24h" />);
      await user.click(chart("web-01", "CPU"));

      const row = screen.getByText("web-01").closest("tr")!;
      for (const place of [row, lanes()[0]!]) {
        expect(
          within(place).getByRole("img", { name: "CPU now 11 %" }),
        ).toBeInTheDocument();
      }
    });

    it("closes from any of the host's four charts", async () => {
      const user = userEvent.setup();
      render(<HostTable rows={two} range="24h" />);
      await user.click(chart("web-01", "CPU"));
      await user.click(chart("web-01", "Traffic"));
      expect(lanes()).toHaveLength(0);
    });

    it("opens from the cell around a chart, not from the host's name cell", async () => {
      const user = userEvent.setup();
      render(<HostTable rows={two} range="24h" />);
      const nameCell = screen.getByText("web-01").closest("td")!;

      await user.click(nameCell);
      expect(lanes()).toHaveLength(0);

      await user.click(chart("web-01", "Memory").closest("td")!);
      expect(openRow()).toBe("web-01");
      expect(chart("web-01", "Memory")).toHaveFocus();
    });

    it("closes on Escape, on the chart and inside the lanes", async () => {
      const user = userEvent.setup();
      render(<HostTable rows={two} range="24h" />);
      await user.click(chart("web-01", "Memory"));
      await user.keyboard("{Escape}");
      expect(lanes()).toHaveLength(0);
      expect(chart("web-01", "Memory")).toHaveFocus();

      await user.click(chart("web-01", "Memory"));
      await holdInLanes(user);
      expect(chart("web-01", "Memory")).not.toHaveFocus();
      await user.keyboard("{Escape}");
      expect(lanes()).toHaveLength(0);
      expect(chartsOf("web-01")).toContain(document.activeElement);
    });

    it("hands the focus back to the chart that opened the host", async () => {
      const user = userEvent.setup();
      render(<HostTable rows={two} range="24h" />);
      await user.click(chart("web-01", "Filesystem"));
      await holdInLanes(user);
      await user.keyboard("{Escape}");
      expect(lanes()).toHaveLength(0);
      expect(chart("web-01", "Filesystem")).toHaveFocus();
    });

    it("hands the focus to the first visible chart when the opener is hidden", async () => {
      // jsdom focuses a hidden element; a browser does not.
      const focus = HTMLElement.prototype.focus;
      vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
        this: HTMLElement,
        options,
      ) {
        if (this.closest("[hidden]") === null) focus.call(this, options);
      });
      const user = userEvent.setup();
      render(<HostTable rows={two} range="24h" />);
      const [cpu, memory] = [chart("web-01", "CPU"), chart("web-01", "Memory")];
      const traffic = chart("web-01", "Traffic");
      const disk = chart("web-01", "Filesystem");
      await user.click(memory);
      await holdInLanes(user);
      for (const trend of [cpu, memory, traffic]) trend.hidden = true;
      await user.keyboard("{Escape}");
      expect(lanes()).toHaveLength(0);
      expect(disk).toHaveFocus();
    });

    // A host that gets a mark moves to the other table, and its row with it.
    it("hands the focus to a chart of the new row when the opener is gone", async () => {
      const user = userEvent.setup();
      const { rerender } = render(<HostTable rows={two} range="24h" />);
      const opener = chart("web-01", "Memory");
      await user.click(opener);
      rerender(
        <HostTable
          rows={two}
          range="24h"
          severity={(row) => (row.id === 1 ? "warning" : null)}
        />,
      );
      expect(opener).not.toBeInTheDocument();
      await holdInLanes(user);
      await user.keyboard("{Escape}");
      expect(lanes()).toHaveLength(0);
      expect(chart("web-01", "CPU")).toHaveFocus();
    });

    it("keeps one host open over both tables, under its findings", async () => {
      const user = userEvent.setup();
      const { container } = render(
        <HostTable
          rows={two}
          range="24h"
          severity={(row) => (row.id === 2 ? "warning" : null)}
          findings={(row) =>
            row.id !== 2
              ? []
              : [
                  {
                    hostId: "2",
                    hostname: "db-01",
                    severity: "warning",
                    since: "2026-08-10T13:00:00Z",
                    evidence: null,
                    tab: "storage",
                    kind: "disk",
                    label: "Filesystem nearly full",
                    what: "/var is 91% full",
                  },
                ]
          }
        />,
      );
      await user.click(chart("db-01", "CPU"));
      const details = [...container.querySelectorAll("tr.rowdetail")];
      expect(details).toHaveLength(2);
      expect(details[0]).toHaveTextContent("/var is 91% full");
      expect(details[1]).toContainElement(lanes()[0]!);

      await user.click(chart("web-01", "CPU"));
      expect(lanes()).toHaveLength(1);
      expect(openRow()).toBe("web-01");
      expect(chart("db-01", "CPU")).toHaveAttribute("aria-expanded", "false");
    });

    it("closes on a press in its lanes or beside a finding, not on Mute", async () => {
      const user = userEvent.setup();
      const { container } = render(
        <HostTable
          rows={two}
          range="24h"
          severity={(row) => (row.id === 2 ? "warning" : null)}
          findings={(row) =>
            row.id !== 2
              ? []
              : [
                  {
                    hostId: "2",
                    hostname: "db-01",
                    severity: "warning",
                    since: "2026-08-10T13:00:00Z",
                    evidence: null,
                    tab: "storage",
                    kind: "disk",
                    label: "Filesystem nearly full",
                    what: "/var is 91% full",
                    mute: {
                      kind: "disk",
                      subject: "var",
                      open: true,
                      reach: "Mutes this filesystem.",
                    },
                  },
                ]
          }
          mutes={{
            mutes: [],
            loadError: null,
            liftErrors: [],
            lifting: new Set(),
            lift: async () => {},
            add: () => {},
            refresh: () => {},
          }}
        />,
      );
      const finding = container.querySelector(".attn-row")!;

      // Closed, the line beside a finding opens nothing.
      await user.click(finding);
      expect(lanes()).toHaveLength(0);

      await user.click(chart("db-01", "Memory"));
      await user.click(within(lanes()[0]!).getByRole("heading"));
      expect(lanes()).toHaveLength(0);
      expect(chart("db-01", "Memory")).toHaveFocus();

      await user.click(chart("db-01", "Memory"));
      await user.click(screen.getByRole("button", { name: /^mute/i }));
      expect(lanes()).toHaveLength(1);

      // Nor anywhere else in the open form, its error included.
      const form = screen.getByRole("form", { name: /^mute/i });
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
      await user.click(within(form).getByRole("button", { name: "Mute" }));
      const error = await within(form).findByRole("alert");
      for (const beside of [
        form,
        within(form).getByText("Mutes this filesystem."),
        error,
      ]) {
        await user.click(beside);
        expect(lanes()).toHaveLength(1);
      }

      await user.click(finding);
      expect(lanes()).toHaveLength(0);
    });

    it("redraws the open lanes from the next poll's rows", async () => {
      const user = userEvent.setup();
      const { rerender } = render(<HostTable rows={two} range="24h" />);
      await user.click(chart("web-01", "CPU"));
      const cpu = () => lanes()[0]!.querySelector(".lane")!;
      const line = () => cpu().querySelector("path[data-area]")!;
      expect(cpu()).toHaveTextContent("11%");
      const before = line().getAttribute("d");

      rerender(
        <HostTable
          rows={[{ ...two[0]!, cpu_total: 77, reporting: [12, 11, 77] }]}
          range="24h"
        />,
      );
      expect(cpu()).toHaveTextContent("77%");
      expect(line().getAttribute("d")).not.toBe(before);
    });

    it("leaves the open host to a caller that holds it", async () => {
      const user = userEvent.setup();
      const onOpenHost = vi.fn();
      render(
        <HostTable
          rows={two}
          range="24h"
          openHost="2"
          onOpenHost={onOpenHost}
        />,
      );
      expect(openRow()).toBe("db-01");
      await user.click(chart("web-01", "CPU"));
      await user.click(chart("db-01", "CPU"));
      expect(onOpenHost.mock.calls).toEqual([["1"], [null]]);
      expect(openRow()).toBe("db-01");
    });
  });

  // Each finding is a row of its own under the host it belongs to, and says
  // on the spot how to stop being told about it. Without a mute target (two
  // full disks in one line) there is no single thing to mute.
  it("prints each finding under its host, with a mute where one applies", () => {
    const finding = {
      hostId: "2",
      hostname: "db-01",
      severity: "warning" as const,
      since: "2026-08-10T13:00:00Z",
      evidence: null,
      tab: "storage" as const,
    };
    const { container } = render(
      <HostTable
        rows={[
          makeRow({ id: 1, hostname: "web-01" }),
          makeRow({ id: 2, hostname: "db-01" }),
        ]}
        range="24h"
        now={new Date()}
        severity={(row) => (row.id === 2 ? "warning" : null)}
        findings={(row) =>
          row.id !== 2
            ? []
            : [
                {
                  ...finding,
                  kind: "disk",
                  label: "Filesystem nearly full",
                  what: "/var is 91% full",
                  mute: { kind: "disk", subject: "var", open: true },
                },
                {
                  ...finding,
                  kind: "drive",
                  label: "Drive errors",
                  what: "sda has 2 pending sectors (+1 more)",
                },
              ]
        }
        mutes={{
          mutes: [],
          loadError: null,
          liftErrors: [],
          lifting: new Set(),
          lift: async () => {},
          add: () => {},
          refresh: () => {},
        }}
      />,
    );

    const details = [
      ...container.querySelectorAll<HTMLElement>("tr.rowdetail"),
    ];
    expect(details).toHaveLength(2);
    expect(details[0]!.previousElementSibling).toHaveTextContent("db-01");
    expect(details[0]).toHaveTextContent("/var is 91% full");
    expect(
      within(details[0]!).getByRole("button", { name: /^mute/i }),
    ).toBeInTheDocument();
    expect(details[1]).toHaveTextContent("sda has 2 pending sectors");
    expect(within(details[1]!).queryByRole("button")).toBeNull();
  });

  // The group follows the mark, not only the conditions: a host the row
  // judges offline is in "Needs attention" before the hub has said so.
  it("puts a host that stopped reporting in the attention group", () => {
    const { container } = render(
      <HostTable
        rows={[
          makeRow({ id: 1, hostname: "web-01" }),
          makeRow({
            id: 2,
            hostname: "nas",
            last_seen: "2020-01-01T00:00:00Z",
          }),
        ]}
        range="24h"
      />,
    );

    const first = container.querySelector("tbody .host-cell-name");
    expect(first?.textContent).toBe("nas");
  });

  // Critical before warning inside the group, the order the card view uses.
  it("ranks critical above warning inside the attention group", () => {
    const { container } = render(
      <HostTable
        rows={[
          makeRow({ id: 1, hostname: "warn" }),
          makeRow({ id: 2, hostname: "crit" }),
          makeRow({ id: 3, hostname: "ok" }),
        ]}
        range="24h"
        severity={(row) =>
          row.id === 1 ? "warning" : row.id === 2 ? "critical" : null
        }
      />,
    );

    expect(
      [...container.querySelectorAll(".host-cell-name")].map(
        (a) => a.textContent,
      ),
    ).toEqual(["crit", "warn", "ok"]);
  });

  it("renders the empty state instead of a headerless table when there are no hosts", () => {
    render(<HostTable rows={[]} range="24h" />);

    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText(/no hosts/i)).toBeInTheDocument();
  });
});
