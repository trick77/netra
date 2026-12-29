import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ABSENT } from "../../lib/format";
import { groupLabels } from "../../testing/groups";
import {
  FleetContainers,
  containerColumns,
  type ContainerRow,
} from "./FleetContainers";

function makeRow(overrides: Partial<ContainerRow> = {}): ContainerRow {
  return {
    id: 1,
    container_key: "9f2c1ab3",
    name: "postgres",
    image: "postgres:16",
    is_agent: false,
    docker_state: null,
    health: null,
    state_since: null,
    started_at: null,
    restarts_window: 0,
    recreates_window: 0,
    last_restart: null,
    restarts_window_seconds: 86400,
    restart_count: null,
    labels: null,
    last_seen: "2026-08-10T14:00:00Z",
    host_id: 7,
    hostname: "db-01",
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("containerColumns", () => {
  it("carries a Host column fleet-wide and drops it on a single host", () => {
    expect(containerColumns({ showHost: true }).map((c) => c.header)).toContain(
      "Host",
    );
    expect(
      containerColumns({ showHost: false }).map((c) => c.header),
    ).not.toContain("Host");
  });
});

describe("FleetContainers", () => {
  // The rows stand in groups here, one stack per host, and one figure is open
  // across all of them.
  it("expands a chart under its row, one at a time, and follows the poll", async () => {
    const fetchStub = vi.fn();
    vi.stubGlobal("fetch", fetchStub);
    const api = makeRow({
      container_key: "web/api",
      name: "api",
      cpu: [10, 100],
      mem: [1e8, 2e8],
    });
    const cron = makeRow({
      id: 2,
      container_key: "jobs/cron",
      name: "cron",
      host_id: 8,
      hostname: "web-01",
      cpu: [1, 2],
      mem: [1e8, 1e8],
    });
    const button = (name: string) => screen.getByRole("button", { name });
    const figure = (name: string) => screen.queryByRole("group", { name });
    const ink = (el: HTMLElement) =>
      el.querySelector("svg path[data-line]")!.getAttribute("stroke");

    const { rerender } = render(<FleetContainers rows={[api, cron]} />);
    const cell = button("Expand CPU for cron");
    await userEvent.click(cell);

    const open = figure("CPU · cron")!;
    expect(cell).toHaveAttribute("aria-expanded", "true");
    expect(open.closest("tr.xp-row")!.previousElementSibling).toBe(
      cell.closest("tr"),
    );
    expect(ink(open)).toBe(ink(cell));
    // The fleet's peak, which is the other row's.
    expect(within(open).getByText("100%")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();

    rerender(<FleetContainers rows={[api, { ...cron, cpu: [2, 60] }]} />);
    // At cursor, then latest.
    expect(
      within(figure("CPU · cron")!).getAllByRole("cell")[1],
    ).toHaveTextContent("60%");

    await userEvent.click(button("Expand Memory for api"));
    expect(figure("CPU · cron")).toBeNull();
    expect(figure("Memory · api")).toBeInTheDocument();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("renders the same row plus a Host column", () => {
    render(<FleetContainers rows={[makeRow()]} showHost />);

    const headers = screen
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(headers).toEqual(
      containerColumns({ showHost: true }).map((c) => c.header),
    );

    // Groups start collapsed, so the rows are not in the DOM until the
    // disclosure is opened.
    // [0] is the header rail and [1] the host's group header; the data
    // rows follow it.
    const row = screen.getAllByRole("row")[2]!;
    expect(within(row).getByText("postgres")).toBeInTheDocument();
    expect(within(row).getByText("db-01")).toBeInTheDocument();
  });

  // A stack is what somebody deployed and what fails together; a host is
  // where it happens to run. Both are in the heading, so the host names the
  // group once instead of every row restating it.
  it("groups the rows by stack, naming the project and linking the host", () => {
    render(
      <FleetContainers
        rows={[
          makeRow({ container_key: "shop/db" }),
          makeRow({
            id: 2,
            container_key: "shop/web",
            host_id: 8,
            hostname: "web-01",
          }),
        ]}
      />,
    );

    const heads = screen.getAllByRole("rowheader");
    expect(groupLabels().map((l) => l.split(" · ")[0])).toEqual([
      "shop on db-01",
      "shop on web-01",
    ]);
    expect(
      within(heads[0]!).getByRole("link", { name: "db-01" }),
    ).toHaveAttribute("href", "/hosts/7/overview");
  });

  // Ordered by hostname then project, so a host's stacks stay contiguous --
  // which is what keeps "by host" a readable order of this list rather than a
  // second view of it. On the raw key the groups came out in host
  // registration order, beside a Hosts tab the read API returns
  // alphabetically.
  it("orders the groups by hostname, then by project", () => {
    render(
      <FleetContainers
        rows={[
          makeRow({ host_id: 9, hostname: "web-01", container_key: "b/one" }),
          makeRow({
            id: 2,
            host_id: 9,
            hostname: "web-01",
            container_key: "a/one",
          }),
          makeRow({
            id: 3,
            host_id: 3,
            hostname: "app-01",
            container_key: "z/one",
          }),
        ]}
      />,
    );

    expect(groupLabels().map((l) => l.split(" · ")[0])).toEqual([
      "z on app-01",
      "a on web-01",
      "b on web-01",
    ]);
  });

  // Two hosts in different sites may share a hostname (see HostTable), so
  // grouping on the NAME would merge two machines into one group and file
  // one host's containers under the other host's link.
  it("groups on the host id, not on the hostname", () => {
    render(
      <FleetContainers
        rows={[
          makeRow({ host_id: 7, hostname: "db-01" }),
          makeRow({ id: 2, host_id: 9, hostname: "db-01" }),
        ]}
      />,
    );

    expect(screen.getAllByRole("rowheader")).toHaveLength(2);
  });

  it("renders an unnamed container as absent, never as a blank or a zero", () => {
    render(<FleetContainers rows={[makeRow({ name: null, image: null })]} />);

    const row = screen.getAllByRole("row")[2]!;
    // The name is not absent: the key stands in for it, as the link --
    // absence of a name is not absence of a container, and the link is the
    // only place the key can be read. The image line is simply not drawn.
    expect(within(row).queryByText(ABSENT)).toBeNull();
    expect(row.querySelector(".host-cell-site")).toBeNull();
    expect(
      within(row).getByRole("link", { name: "9f2c1ab3" }),
    ).toBeInTheDocument();
  });

  it("links each container to its detail page", () => {
    render(<FleetContainers rows={[makeRow()]} />);

    expect(screen.getByRole("link", { name: /postgres/ })).toHaveAttribute(
      "href",
      "/containers/7/9f2c1ab3",
    );
  });

  it("says so when the fleet runs no containers", () => {
    render(<FleetContainers rows={[]} />);

    expect(screen.getByText(/no containers/i)).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("marks the agent's own container so it is not read as a workload", () => {
    render(<FleetContainers rows={[makeRow({ is_agent: true })]} />);

    expect(screen.getByText("agent")).toBeInTheDocument();
  });

  // "None reported" and "not read yet" are different facts, and only the
  // first is a statement about the fleet. Saying it while the fan-out had
  // never run told an operator their fleet ran no containers when nobody
  // had looked.
  it("does not claim the fleet runs no containers before they are read", () => {
    render(<FleetContainers rows={[]} showHost loaded={false} />);

    expect(screen.queryByText(/no host has reported a container/i)).toBeNull();
    expect(screen.getByText(/not read yet/i)).toBeInTheDocument();
  });

  it("says no host runs one once they have been read", () => {
    render(<FleetContainers rows={[]} showHost loaded />);

    expect(
      screen.getByText(/no host has reported a container/i),
    ).toBeInTheDocument();
  });

  // A column of independently scaled sparklines compares nothing: each row
  // fills its own box, so the busiest container and the idlest draw the
  // same picture. The ceiling is shared across the list.
  it("scales every row's CPU against the list's peak, not its own", () => {
    const busy = makeRow({
      container_key: "web/api",
      cpu: [10, 90],
      mem: [1, 2],
    });
    const idle = makeRow({
      container_key: "web/cron",
      cpu: [1, 2],
      mem: [1, 2],
    });

    const { container } = render(
      <FleetContainers rows={[busy, idle]} showHost loaded />,
    );

    const paths = [...container.querySelectorAll("path[data-line]")].map((p) =>
      p.getAttribute("d"),
    );
    // Four charts (two rows x CPU+memory); the two CPU lines must differ.
    expect(paths.length).toBeGreaterThanOrEqual(4);
    expect(paths[0]).not.toBe(paths[2]);
  });

  // A list nobody fetched metrics for renders as it always did, rather than
  // growing two columns of permanent gaps.
  it("shows no trend columns when the rows carry no trends", () => {
    render(<FleetContainers rows={[makeRow()]} showHost loaded />);

    expect(screen.queryByRole("columnheader", { name: "CPU" })).toBeNull();
  });

  // A failed poll freezes the page's clock; a heading on the running one would
  // badge every stack three minutes into a hub outage.
  it("judges a stack's heading by the page's clock", () => {
    const frozen = new Date(Date.now() - 5 * 60_000);
    const seen = new Date(frozen.getTime() - 10_000).toISOString();
    const rows = [makeRow({ last_seen: seen, host_last_seen: seen })];

    const { unmount } = render(<FleetContainers rows={rows} now={frozen} />);
    expect(groupLabels()).toHaveLength(1);
    expect(screen.queryByText(/not reporting/)).toBeNull();
    unmount();

    render(<FleetContainers rows={rows} />);
    expect(screen.getByText("1 host not reporting")).toBeInTheDocument();
  });
});

// A host whose cgroup hierarchy is not mounted contributes NO rows, so nothing
// in `rows` can explain the gap -- the explanation has to come from the hosts
// the rows are missing from. Before this, a misconfigured fleet was
// indistinguishable from a fleet running nothing.
describe("FleetContainers and the containers capability", () => {
  const broken = {
    hostname: "db-01",
    capabilities: { containers: "no-cgroup-scopes" },
  };

  it("explains an empty list instead of shrugging at it", () => {
    render(<FleetContainers rows={[]} showHost loaded hosts={[broken]} />);

    expect(screen.getByText("No containers collected")).toBeInTheDocument();
    expect(screen.getByText(/setup-agent\.sh/)).toBeInTheDocument();
    expect(screen.queryByText("No host has reported a container.")).toBeNull();
  });

  // The generic wording is still right for a fleet that genuinely runs none.
  it("keeps the plain empty state when no host reported a problem", () => {
    render(
      <FleetContainers
        rows={[]}
        showHost
        loaded
        hosts={[{ hostname: "db-01", capabilities: {} }]}
      />,
    );

    expect(
      screen.getByText("No host has reported a container."),
    ).toBeInTheDocument();
  });

  // The mixed fleet: rows present, and still short by a whole host.
  it("says a non-empty list is incomplete, above the table", () => {
    const { container } = render(
      <FleetContainers
        rows={[makeRow({ host_id: 9, hostname: "web-01" })]}
        showHost
        loaded
        hosts={[broken, { hostname: "web-01", capabilities: {} }]}
      />,
    );

    const note = screen.getByText(/This list is incomplete/);
    expect(note).toBeInTheDocument();
    expect(note.textContent).toContain("db-01");
    // Above the table, not below it: a list short by a host looks complete,
    // and nobody scrolls past a table they believe is finished.
    const table = container.querySelector("table");
    expect(
      note.compareDocumentPosition(table!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  // no-docker-socket means the names are missing, NOT the containers. A fleet
  // of hosts with no Docker installed reports it alongside an empty list and
  // is perfectly healthy -- "No containers collected" over that turns a fleet
  // running none into a fault and drops the only true sentence about it.
  it("does not call a Docker-less fleet a collection failure", () => {
    render(
      <FleetContainers
        rows={[]}
        showHost
        loaded
        hosts={[
          {
            hostname: "tiny",
            capabilities: { containers: "no-docker-socket" },
          },
        ]}
      />,
    );

    expect(
      screen.getByText("No host has reported a container."),
    ).toBeInTheDocument();
    expect(screen.queryByText("No containers collected")).toBeNull();
    // Beside the empty state, not instead of it: both facts hold.
    expect(screen.getByText(/Docker socket/)).toBeInTheDocument();
  });

  // A filter is not a fact about the fleet, so the fleet-wide sentence must
  // not be the answer to one.
  it("answers an unmatched filter about the filter, not about the fleet", () => {
    render(
      <FleetContainers rows={[]} showHost loaded filtered hosts={[broken]} />,
    );

    expect(screen.getByText("No containers match")).toBeInTheDocument();
    expect(screen.queryByText("No host has reported a container.")).toBeNull();
    expect(screen.queryByText(/setup-agent\.sh/)).toBeNull();
  });

  // Still fetching is a different fact from incomplete, and only one of them
  // is a statement about the fleet.
  it("stays quiet while the fan-out is still running", () => {
    render(
      <FleetContainers rows={[]} showHost loaded={false} hosts={[broken]} />,
    );

    expect(screen.getByText("Containers not read yet")).toBeInTheDocument();
    expect(screen.queryByText(/setup-agent\.sh/)).toBeNull();
  });
});
