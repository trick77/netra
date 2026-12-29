import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Table, type Column } from "./Table";
import { Expandable } from "./charts/Expandable";
import { ABSENT } from "../lib/format";

interface Row {
  id: string;
  name: string;
  cpu: number;
}

const rows: Row[] = [
  { id: "h1", name: "host-a", cpu: 12 },
  { id: "h2", name: "host-b", cpu: 87 },
  { id: "h3", name: "host-c", cpu: 45 },
];

const columns: Column<Row>[] = [
  { key: "name", header: "Host", cell: (r) => r.name },
  { key: "cpu", header: "CPU", align: "right", cell: (r) => `${r.cpu}%` },
];

describe("Table", () => {
  // A column where most rows have nothing to report draws a stack of dashes,
  // and at full data contrast the stack is read before the rows that do say
  // something. A cell that merely CONTAINS the marker is a real reading with
  // half of it missing and keeps its contrast.
  it("dims a cell whose whole output is the absent marker, and only that", () => {
    const { container } = render(
      <Table
        columns={[
          { key: "a", header: "Absent", cell: () => ABSENT },
          { key: "b", header: "Partial", cell: () => `${ABSENT} · 8 GiB` },
        ]}
        rows={[{ id: "h1", name: "host-a", cpu: 1 }]}
        rowKey={(r) => r.id}
      />,
    );
    const dimmed = container.querySelectorAll("tbody .absent");
    expect(dimmed).toHaveLength(1);
    expect(dimmed[0]!.textContent).toBe(ABSENT);
  });

  it("keeps a row's details under it through a sort", () => {
    const { container } = render(
      <Table
        columns={[{ ...columns[1]!, sortValue: (r: Row) => r.cpu }]}
        rows={rows}
        rowKey={(r) => r.id}
        rowDetails={(r) =>
          r.id === "h2" ? [{ key: "note", content: "running hot" }] : []
        }
      />,
    );
    const lines = () =>
      [...container.querySelectorAll("tbody tr")].map((tr) => tr.textContent);
    expect(lines()).toEqual(["12%", "87%", "running hot", "45%"]);

    fireEvent.click(screen.getByRole("button", { name: /cpu/i }));
    const sorted = lines();
    expect(sorted[sorted.indexOf("87%") + 1]).toBe("running hot");
    expect(sorted).not.toEqual(["12%", "87%", "running hot", "45%"]);
  });

  it("renders one <tr> per row in tbody", () => {
    render(<Table columns={columns} rows={rows} rowKey={(r) => r.id} />);
    const body = screen.getByRole("table").querySelector("tbody")!;
    expect(body.querySelectorAll("tr")).toHaveLength(3);
  });

  it("renders a header cell per column with scope=col", () => {
    render(<Table columns={columns} rows={rows} rowKey={(r) => r.id} />);
    const headers = screen.getAllByRole("columnheader");
    expect(headers).toHaveLength(2);
    expect(headers[0]).toHaveTextContent("Host");
    expect(headers[1]).toHaveTextContent("CPU");
    headers.forEach((h) => expect(h).toHaveAttribute("scope", "col"));
  });

  it("renders cell content via Column.cell", () => {
    render(<Table columns={columns} rows={rows} rowKey={(r) => r.id} />);
    expect(screen.getByText("host-a")).toBeInTheDocument();
    expect(screen.getByText("87%")).toBeInTheDocument();
  });

  it("applies Column.align to both th and td for that column", () => {
    render(<Table columns={columns} rows={rows} rowKey={(r) => r.id} />);
    const headers = screen.getAllByRole("columnheader");
    expect(headers[1]).toHaveStyle({ textAlign: "right" });
    const cpuCell = screen.getByText("12%");
    expect(cpuCell.closest("td")).toHaveStyle({ textAlign: "right" });
  });

  it("applies Column.width as an inline style on the header cell", () => {
    const widthCols: Column<Row>[] = [
      { key: "name", header: "Host", width: "200px", cell: (r) => r.name },
    ];
    render(<Table columns={widthCols} rows={rows} rowKey={(r) => r.id} />);
    expect(screen.getByRole("columnheader")).toHaveStyle({ width: "200px" });
  });

  // A pinned row outranks the sort in both directions, and outranks the
  // "unknown sorts last" rule too: the point of pinning is that the row is
  // found at the top without reading, and a null reading must not move it.
  it("keeps a pinFirst row on top through every sort, even with no value", () => {
    const sortable: Column<Row>[] = [
      {
        key: "name",
        header: "Host",
        cell: (r) => r.name,
        sortValue: (r) => r.name,
      },
      {
        key: "cpu",
        header: "CPU",
        cell: (r) => `${r.cpu}%`,
        sortValue: (r) => (r.id === "h3" ? null : r.cpu),
      },
    ];
    render(
      <Table
        columns={sortable}
        rows={rows}
        rowKey={(r) => r.id}
        pinFirst={(r) => r.id === "h3"}
      />,
    );
    const names = () =>
      [
        ...screen
          .getByRole("table")
          .querySelectorAll("tbody tr td:first-child"),
      ].map((td) => td.textContent);
    expect(names()).toEqual(["host-c", "host-a", "host-b"]);
    fireEvent.click(
      screen
        .getByRole("columnheader", { name: /CPU/ })
        .querySelector("button")!,
    );
    expect(names()).toEqual(["host-c", "host-a", "host-b"]);
    fireEvent.click(
      screen
        .getByRole("columnheader", { name: /CPU/ })
        .querySelector("button")!,
    );
    expect(names()).toEqual(["host-c", "host-b", "host-a"]);
    fireEvent.click(
      screen
        .getByRole("columnheader", { name: /Host/ })
        .querySelector("button")!,
    );
    expect(names()).toEqual(["host-c", "host-a", "host-b"]);
  });

  it("renders nothing but an empty tbody when rows is empty", () => {
    render(<Table columns={columns} rows={[]} rowKey={(r) => r.id} />);
    const body = screen.getByRole("table").querySelector("tbody")!;
    expect(body.querySelectorAll("tr")).toHaveLength(0);
  });
});

describe("Table with charts that open in place", () => {
  const charted: Column<Row>[] = [
    { ...columns[0]!, sortValue: (r) => r.name },
    {
      key: "cpu",
      header: "CPU",
      sortValue: (r) => r.cpu,
      cell: (r) => (
        <Expandable
          title={`CPU for ${r.name}`}
          series={[{ name: "cpu", color: "var(--s1)", values: [1, r.cpu] }]}
        >
          <i>spark</i>
        </Expandable>
      ),
    },
  ];
  const table = (over: Partial<Parameters<typeof Table<Row>>[0]> = {}) => (
    <Table columns={charted} rows={rows} rowKey={(r) => r.id} {...over} />
  );
  const open = (name: string) =>
    fireEvent.click(
      screen.getByRole("button", { name: `Expand CPU for ${name}` }),
    );
  /** The body's rows: a host by name, or the class of a row under one. */
  const outline = (container: HTMLElement) =>
    [...container.querySelectorAll(".tablewrap > table > tbody > tr")].map(
      (tr) => tr.className || tr.firstElementChild!.textContent,
    );

  it("opens under the row, after its details, across every column", () => {
    const { container } = render(
      table({
        rowDetails: (r) =>
          r.id === "h2" ? [{ key: "note", content: "running hot" }] : [],
      }),
    );
    expect(container.querySelector(".xp-row")).toBeNull();

    open("host-b");

    expect(outline(container)).toEqual([
      "host-a",
      "host-b",
      "rowdetail",
      "rowdetail xp-row",
      "host-c",
    ]);
    const cell = container.querySelector(".xp-row > td")!;
    expect(cell).toHaveAttribute("colspan", "2");
    expect(cell).toContainElement(
      screen.getByRole("group", { name: "CPU for host-b" }),
    );
  });

  it("stays under its row through a sort", () => {
    const { container } = render(table());
    open("host-a");

    fireEvent.click(screen.getByRole("button", { name: "CPU" }));
    fireEvent.click(screen.getByRole("button", { name: "CPU" }));

    expect(outline(container)).toEqual([
      "host-b",
      "host-c",
      "host-a",
      "rowdetail xp-row",
    ]);
    expect(
      screen.getByRole("group", { name: "CPU for host-a" }),
    ).toBeInTheDocument();
  });

  it("is closed when its row leaves the list and returns", () => {
    const { container, rerender } = render(table());
    open("host-b");

    rerender(table({ rows: rows.filter((r) => r.id !== "h2") }));
    expect(container.querySelector(".xp-row")).toBeNull();
    rerender(table());

    expect(outline(container)).toEqual(["host-a", "host-b", "host-c"]);
  });

  // Without a rowKey the rows are numbered from zero in every group.
  it("opens one row only when two groups number their rows alike", () => {
    const { container } = render(
      table({
        rowKey: undefined,
        groupBy: { key: (r) => r.name, label: (key) => key },
      }),
    );
    open("host-b");
    expect(container.querySelectorAll(".xp-row")).toHaveLength(1);
  });
});

// A long flat list says what is there and nothing about what belongs with
// what. Grouping is that, and it lives here because a group has to interact
// with the sort state, which only this component holds.
describe("Table grouping", () => {
  interface Grouped {
    id: string;
    site: string;
    name: string;
  }

  const groupedColumns: Column<Grouped>[] = [
    {
      key: "name",
      header: "Host",
      cell: (r) => r.name,
      sortValue: (r) => r.name,
    },
  ];

  const groupedRows: Grouped[] = [
    { id: "1", site: "zrh", name: "host-b" },
    { id: "2", site: "ams", name: "host-c" },
    { id: "3", site: "zrh", name: "host-a" },
    { id: "4", site: "", name: "host-d" },
  ];

  const bySite = {
    key: (r: Grouped) => r.site,
    label: (key: string, rs: readonly Grouped[]) =>
      `${key || "unplaced"} (${rs.length})`,
  };

  it("renders one tbody per group, each under its own rowheader", () => {
    render(
      <Table
        columns={groupedColumns}
        rows={groupedRows}
        rowKey={(r) => r.id}
        groupBy={bySite}
      />,
    );
    expect(screen.getByRole("table").querySelectorAll("tbody")).toHaveLength(3);
    expect(screen.getAllByRole("rowheader").map((h) => h.textContent)).toEqual([
      "ams (1)",
      "zrh (2)",
      "unplaced (1)",
    ]);
  });

  it("sorts WITHIN a group, never across them", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    render(
      <Table
        columns={groupedColumns}
        rows={groupedRows}
        rowKey={(r) => r.id}
        groupBy={bySite}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Host" }));

    // host-c is alphabetically last but sits in the first group, because the
    // group it belongs to is not something a column sort may move it out of.
    expect(screen.getAllByRole("cell").map((c) => c.textContent)).toEqual([
      "host-c",
      "host-a",
      "host-b",
      "host-d",
    ]);
  });

  // Identity and order are two questions, and they come apart whenever the
  // key is an id: the fleet groups containers by host_id (two hosts may share
  // a hostname) but must list those groups the way the Hosts tab lists hosts.
  it("orders the groups by `order` when the key is not what to sort on", () => {
    render(
      <Table
        columns={groupedColumns}
        rows={[
          { id: "1", site: "9", name: "web-01" },
          { id: "2", site: "10", name: "app-01" },
          { id: "3", site: "", name: "loose" },
        ]}
        rowKey={(r) => r.id}
        groupBy={{
          key: (r: Grouped) => r.site,
          order: (_k: string, rs: readonly Grouped[]) => rs[0]!.name,
          label: (key: string) => key || "unplaced",
        }}
      />,
    );
    // By name: app-01 (site 10) before web-01 (site 9). By key it would be
    // the other way round, numerically.
    expect(screen.getAllByRole("rowheader").map((h) => h.textContent)).toEqual([
      "10",
      "9",
      "unplaced",
    ]);
  });

  it("is unchanged without groupBy: one tbody, no rowheader", () => {
    render(<Table columns={columns} rows={rows} rowKey={(r) => r.id} />);
    expect(screen.getByRole("table").querySelectorAll("tbody")).toHaveLength(1);
    expect(screen.queryAllByRole("rowheader")).toHaveLength(0);
  });
});

// A group that can be shut is only honest if its heading keeps answering what
// its rows would have -- which is why `cells` and `collapsible` arrive
// together, and why every test below checks both halves.
describe("Table collapsible groups", () => {
  interface Grouped {
    id: string;
    site: string;
    name: string;
  }

  const groupedColumns: Column<Grouped>[] = [
    { key: "name", header: "Host", cell: (r) => r.name },
    { key: "up", header: "Up", width: "120px", cell: () => "yes" },
  ];

  const groupedRows: Grouped[] = [
    { id: "1", site: "zrh", name: "host-a" },
    { id: "2", site: "ams", name: "host-b" },
  ];

  const collapsible = {
    key: (r: Grouped) => r.site,
    label: (key: string) => key,
    labelText: (key: string) => key,
    collapsible: true,
    cells: (_key: string, rs: readonly Grouped[]) => ({
      up: `${rs.length} up`,
    }),
  };

  function renderTable(over: Record<string, unknown> = {}) {
    return render(
      <Table
        columns={groupedColumns}
        rows={groupedRows}
        rowKey={(r) => r.id}
        groupBy={{ ...collapsible, ...over }}
      />,
    );
  }

  // OPEN rather than closed. Closed shipped a Containers tab that arrived
  // showing a column of hostnames and not one container -- a list that hides
  // its own contents has not summarised them.
  it("starts open, with every group's rows in the document", () => {
    renderTable();

    expect(screen.getByText("host-a")).toBeInTheDocument();
    expect(screen.getByText("host-b")).toBeInTheDocument();
    expect(screen.getAllByRole("rowheader")).toHaveLength(2);
  });

  // The heading's own reading is there in both states: it is what a shut group
  // says about itself, and it must not appear or vanish as one is folded.
  it("keeps the group reading readable open or shut", () => {
    renderTable();
    expect(screen.getAllByText("1 up")).toHaveLength(2);

    fireEvent.click(screen.getAllByRole("button", { expanded: true })[0]!);

    expect(screen.getAllByText("1 up")).toHaveLength(2);
  });

  // The point of `cells` over the `summary` it replaces: the group's figure
  // sits in the COLUMN it belongs to, so it lands over the rows' own figures
  // rather than floating after the name where nothing can be compared to it.
  it("puts the group reading in its own column", () => {
    const { container } = renderTable();
    const heading = container.querySelector("tr.grouprow")!;
    const th = heading.querySelector("th")!;
    expect(th.getAttribute("colspan")).toBe("1");

    const cells = heading.querySelectorAll("td");
    expect(cells).toHaveLength(1);
    expect(cells[0]!.textContent).toBe("1 up");
    // And it carries the column's width, or the alignment this exists for is
    // lost on the one row that most needs it.
    expect((cells[0] as HTMLElement).style.width).toBe("120px");
  });

  // A caller that fills no cells keeps the single full-width heading every
  // other grouped table in the app has. This is the regression guard for the
  // six callers that never asked for any of this.
  it("keeps a full-width heading when no cells are given", () => {
    const { container } = renderTable({ cells: undefined });
    const th = container.querySelector("tr.grouprow th")!;
    expect(th.getAttribute("colspan")).toBe("2");
    expect(container.querySelectorAll("tr.grouprow td")).toHaveLength(0);
  });

  it("folds a group its predicate calls closed, and leaves the rest open", () => {
    renderTable({ defaultOpen: (key: string) => key !== "ams" });
    expect(screen.queryByText("host-b")).toBeNull();
    expect(screen.getByText("host-a")).toBeInTheDocument();
  });

  // Folding is only safe if it is decided ONCE. The fleet re-polls every sixty
  // seconds over states derived per render, so a predicate consulted again
  // would fold and unfold groups under a reader who touched nothing.
  it("latches the default rather than re-deciding on every render", () => {
    let openAll = true;
    const view = (
      <Table
        columns={groupedColumns}
        rows={groupedRows}
        rowKey={(r) => r.id}
        groupBy={{ ...collapsible, defaultOpen: () => openAll }}
      />
    );
    const { rerender } = render(view);
    expect(screen.getByText("host-b")).toBeInTheDocument();

    // The predicate now says the opposite. Nothing may move: these groups
    // were seeded on first sight.
    openAll = false;
    rerender(
      <Table
        columns={groupedColumns}
        rows={groupedRows}
        rowKey={(r) => r.id}
        groupBy={{ ...collapsible, defaultOpen: () => openAll }}
      />,
    );
    expect(screen.getByText("host-b")).toBeInTheDocument();
  });

  // A poll hands the table fresh rows every minute. With no new group there
  // is nothing to seed, so it must render once, not seed-and-render-again.
  it("renders a poll with no new group once", () => {
    let cells = 0;
    const columns: Column<(typeof groupedRows)[number]>[] = [
      {
        key: "name",
        header: "Host",
        cell: (r) => {
          cells++;
          return r.name;
        },
      },
    ];
    const view = (rows: typeof groupedRows) => (
      <Table
        columns={columns}
        rows={rows}
        rowKey={(r) => r.id}
        groupBy={{ ...collapsible, defaultOpen: () => true }}
      />
    );
    const { rerender } = render(view(groupedRows));

    cells = 0;
    rerender(view([...groupedRows]));
    expect(cells).toBe(groupedRows.length);
  });

  // A group that turns up on a later poll is still seeded, folded if its
  // predicate says so, without touching the groups already there.
  it("seeds a group that appears on a later poll", () => {
    const view = (rows: typeof groupedRows) => (
      <Table
        columns={groupedColumns}
        rows={rows}
        rowKey={(r) => r.id}
        groupBy={{ ...collapsible, defaultOpen: (k: string) => k !== "fra" }}
      />
    );
    const { rerender } = render(view(groupedRows));
    rerender(view([...groupedRows, { id: "3", site: "fra", name: "host-c" }]));

    expect(screen.queryByText("host-c")).toBeNull();
    expect(screen.getByText("host-a")).toBeInTheDocument();
    expect(screen.getByText("host-b")).toBeInTheDocument();
  });

  // And the reader still wins over the seed.
  it("lets a click reopen a group that arrived folded", () => {
    renderTable({ defaultOpen: () => false });
    expect(screen.queryByText("host-a")).toBeNull();

    fireEvent.click(screen.getAllByRole("button", { expanded: false })[0]!);

    expect(screen.getByText("host-b")).toBeInTheDocument();
  });

  it("shuts one group without shutting the others", () => {
    renderTable();

    // Ordered by key: ams first, zrh second.
    fireEvent.click(screen.getAllByRole("button", { expanded: true })[0]!);

    expect(screen.queryByText("host-b")).toBeNull();
    expect(screen.getByText("host-a")).toBeInTheDocument();
  });

  // The disclosure's accessible name cannot come from the heading beside it:
  // that is a heading, not a label for this control, and the key is not always
  // readable either (the fleet groups on a host id).
  it("names the disclosure after the group, not after the key", () => {
    renderTable({ labelText: () => "Zurich" });

    expect(
      screen.getAllByRole("button", { name: "Zurich" }).length,
    ).toBeGreaterThan(0);
  });

  // What a search box sets. Rows arrive already filtered, so a group still
  // standing has a hit in it, and a hit inside a shut group is a hit the
  // reader cannot see.
  it("forceExpanded opens every group at once", () => {
    renderTable({ forceExpanded: true });

    expect(screen.getByText("host-a")).toBeInTheDocument();
    expect(screen.getByText("host-b")).toBeInTheDocument();
  });

  // The filter overrides the reader's choice WITHOUT overwriting it, so
  // clearing the box puts the list back exactly where they left it.
  it("restores what the reader had shut when forceExpanded goes away", () => {
    const { rerender } = renderTable();

    // Shut ams by hand, leave zrh open.
    fireEvent.click(screen.getAllByRole("button", { expanded: true })[0]!);
    expect(screen.queryByText("host-b")).toBeNull();

    const table = (over: Record<string, unknown>) => (
      <Table
        columns={groupedColumns}
        rows={groupedRows}
        rowKey={(r: Grouped) => r.id}
        groupBy={{ ...collapsible, ...over }}
      />
    );
    rerender(table({ forceExpanded: true }));
    expect(screen.getByText("host-b")).toBeInTheDocument();

    rerender(table({ forceExpanded: false }));
    expect(screen.getByText("host-a")).toBeInTheDocument();
    expect(screen.queryByText("host-b")).toBeNull();
  });

  // The same promise, against the click that used to break it: while the
  // filter holds every group open the disclosure cannot move anything, so a
  // reader who clicks one -- meaning to shut the noise -- must not have that
  // click applied behind the filter and handed back to them when it clears.
  it("ignores a click while forceExpanded, rather than remembering it", () => {
    const table = (over: Record<string, unknown>) => (
      <Table
        columns={groupedColumns}
        rows={groupedRows}
        rowKey={(r: Grouped) => r.id}
        groupBy={{ ...collapsible, ...over }}
      />
    );
    const { rerender } = render(table({}));

    // Shut ams by hand, then filter: both groups are open now.
    fireEvent.click(screen.getAllByRole("button", { expanded: true })[0]!);
    rerender(table({ forceExpanded: true }));

    // Click both headers while the filter holds them open: nothing moves.
    for (const button of screen.getAllByRole("button", { expanded: true })) {
      fireEvent.click(button);
    }
    expect(screen.getByText("host-a")).toBeInTheDocument();
    expect(screen.getByText("host-b")).toBeInTheDocument();

    // ... and clearing it leaves exactly what the reader had: ams shut, zrh
    // open. Without the guard, both clicks would have landed -- ams open,
    // zrh shut.
    rerender(table({ forceExpanded: false }));
    expect(screen.getByText("host-a")).toBeInTheDocument();
    expect(screen.queryByText("host-b")).toBeNull();
  });

  // A group that is not collapsible has no disclosure at all -- the lists
  // that group without summarising are unchanged.
  it("draws no disclosure when the caller did not ask for one", () => {
    render(
      <Table
        columns={groupedColumns}
        rows={groupedRows}
        rowKey={(r) => r.id}
        groupBy={{ key: (r: Grouped) => r.site, label: (key: string) => key }}
      />,
    );

    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.getByText("host-a")).toBeInTheDocument();
  });
});
