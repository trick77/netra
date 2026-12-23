// HostTable renders ONE column definition (hostColumns, Task 11) and may not
// invent a cell, drop one, or reorder them: the whole point of the shared
// definition is that adding a column there is what puts it on the page.
import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
    uptime_s: 864_000,
    threads: null,
    cpu: [{ name: "user", color: "var(--s1)", values: [10, 12, 11] }],
    reporting: [10, 12, 11],
    mem: [{ name: "used", color: "var(--s1)", values: [3e9, 3.5e9, 4e9] }],
    rx: [1e6, 2e6],
    tx: [5e5, 6e5],
    net_rx_bytes: 1.5e6,
    net_tx_bytes: 5.5e5,
    fullest: { mount: "/data", pct: 88 },
    disk: [],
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

  // The dialog leaves the table, so no rule for the table's rows reaches its
  // text or its stats.
  it("opens an enlarged chart outside the table", async () => {
    const user = userEvent.setup();
    const { container } = render(<HostTable rows={[makeRow()]} range="24h" />);
    await user.click(
      screen.getByRole("button", { name: "Enlarge CPU for web-01" }),
    );
    expect(container).not.toContainElement(screen.getByRole("dialog"));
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
