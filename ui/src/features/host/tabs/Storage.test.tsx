import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MdArray, MdSync, MetricsResponse } from "../../../lib/api";
import { ABSENT } from "../../../lib/format";
import { Chart } from "../../../ui/charts/Chart";
import { trendColor } from "../../../ui/Meter";
import { STORAGE_GROUPS } from "../chartSpecs";
import type { DiskThresholds } from "../../fleet/conditions";
import { DriveRows, FilesystemTable, MdArrays, usedChange } from "./Storage";

vi.mock("../../../ui/charts/Chart", async (original) => {
  const actual = await original<typeof import("../../../ui/charts/Chart")>();
  return { ...actual, Chart: vi.fn(actual.Chart) };
});

/** What the chart of this name was last drawn from. */
function drawn(label: string) {
  const { series, mark, min, max, mirrorPeak } = vi
    .mocked(Chart)
    .mock.calls.map(([props]) => props)
    .filter((props) => props.label === label)
    .at(-1)!;
  return {
    series: series.map(({ color, values }) => ({ color, values })),
    mark,
    min,
    max,
    mirrorPeak,
  };
}

/** Opens a chart and answers the row its figure stands in. */
async function expand(button: HTMLElement): Promise<HTMLElement> {
  await userEvent.click(button);
  expect(button).toHaveAttribute("aria-expanded", "true");
  expect(screen.queryByRole("dialog")).toBeNull();
  const opened = button.closest("tr")!.nextElementSibling as HTMLElement;
  expect(opened).toHaveClass("xp-row");
  expect(within(opened).getByRole("group")).toBeInTheDocument();
  return opened;
}

async function collapse(button: HTMLElement) {
  await userEvent.click(button);
  expect(button).toHaveAttribute("aria-expanded", "false");
  expect(document.querySelector(".xp-row")).toBeNull();
}

const t0 = Date.parse("2026-08-10T00:00:00Z");
const window = { from: "2026-08-10T00:00:00Z", to: "2026-08-10T00:01:00Z" };
const base = {
  tier: "raw",
  step_s: 60,
  window,
  requested_window: window,
  warnings: [],
  truncated: false,
};

describe("FilesystemTable", () => {
  const mounts = [
    { id: 1, label: "root", mountpoint: "/", device_id: null },
    { id: 2, label: "data", mountpoint: "/data", device_id: null },
    { id: 3, label: "media", mountpoint: "/media", device_id: null },
    // In the inventory, never in the metrics
    { id: 4, label: "gone", mountpoint: "/gone", device_id: null },
  ];
  // root: 500 GB, 450 used, 50 free -> 90% of what df counts.
  // data: 8 TB, 800 used, 7200 free -> 10%.
  // media: 900 GB, 450 used, 450 free -> 50%, a quarter of its inodes used.
  const sizes = {
    ...base,
    family: "filesystem",
    key_columns: ["filesystem"],
    columns: ["total", "used", "free", "inodes_used", "inodes_total"],
    series: [
      {
        key: { filesystem: "root" },
        points: [[t0, 500e9, 450e9, 50e9, null, null]],
      },
      {
        key: { filesystem: "data" },
        points: [[t0, 8000e9, 800e9, 7200e9, null, null]],
      },
      {
        key: { filesystem: "media" },
        points: [[t0, 900e9, 450e9, 450e9, 250, 1000]],
      },
    ],
  } as unknown as MetricsResponse;

  // The mountpoint, without the label printed small beside it
  const firstCells = () =>
    screen
      .getAllByRole("row")
      .slice(1)
      .map(
        (r) =>
          within(r).getAllByRole("cell")[0]!.querySelector(".fsname")!
            .firstChild!.textContent,
      );

  it("puts the fullest mount first, and one never measured last", () => {
    render(<FilesystemTable rows={mounts} metrics={sizes} />);
    expect(firstCells()).toEqual(["/", "/media", "/data", "/gone"]);
  });

  it("reads what is left, how big, and the inode figure", () => {
    render(<FilesystemTable rows={mounts} metrics={sizes} />);
    const media = screen.getAllByRole("row")[2]!;
    expect(media).toHaveTextContent("450 GB");
    expect(media).toHaveTextContent("900 GB");
    expect(media).toHaveTextContent("25%");
    // A mount the metrics never answered for is not an empty disk
    const gone = screen.getAllByRole("row")[4]!;
    expect(gone.textContent).toContain(ABSENT);
    expect(gone.querySelector(".segbar")).toBeNull();
  });

  it("orders Size by bytes and not by the formatted string", async () => {
    render(<FilesystemTable rows={mounts} metrics={sizes} />);
    await userEvent.click(
      within(screen.getByRole("columnheader", { name: /size/i })).getByRole(
        "button",
      ),
    );
    // Ascending: 500 GB, 900 GB, 8 TB, then the unmeasured one
    expect(firstCells().slice(0, 3)).toEqual(["/", "/media", "/data"]);
  });

  it("expands a mount's trend on its 0-100 scale, in the cell's colour", async () => {
    render(
      <FilesystemTable
        rows={mounts}
        metrics={sizes}
        trend
        thresholds={{
          warnPct: 80,
          critPct: 85,
          warnFree: 107e9,
          critFree: 60e9,
        }}
      />,
    );
    const trend = screen.getByRole("img", { name: "root use over time" });
    const button = trend.closest("button")!;
    await expand(button);

    const figure = drawn("Filesystem usage: /");
    expect(figure).toEqual(drawn("root use over time"));
    expect(figure).toMatchObject({ mark: "area", min: 0, max: 100 });
    expect(figure.series[0]!.color).toBe(trendColor("critical"));

    await collapse(button);
  });

  // The hub's rule, both halves of it: 96% of a 250 GB root is nearly out of
  // room and 96% of a 4 TB array still has 160 GB. Before the catalogue is
  // there nobody has judged either, and neither is coloured.
  it("colours a mount by the hub's rule, not by its percentage", () => {
    const at96 = (used: number, free: number) => [t0, used + free, used, free];
    const table = (thresholds?: DiskThresholds) => (
      <FilesystemTable
        rows={mounts.slice(0, 2)}
        thresholds={thresholds}
        metrics={
          {
            ...sizes,
            columns: ["total", "used", "free"],
            series: [
              { key: { filesystem: "root" }, points: [at96(241e9, 9e9)] },
              { key: { filesystem: "data" }, points: [at96(3840e9, 160e9)] },
            ],
          } as unknown as MetricsResponse
        }
      />
    );
    const used = (container: HTMLElement) =>
      [...container.querySelectorAll(".fsused")].map((el) => el.className);

    const { container, rerender } = render(table());
    expect(used(container)).toEqual(["fsused st-ok", "fsused st-ok"]);

    rerender(
      table({ warnPct: 90, critPct: 95, warnFree: 107e9, critFree: 21e9 }),
    );
    expect(used(container)).toEqual(["fsused st-crit", "fsused st-ok"]);
    expect(
      container.querySelector<HTMLElement>(".usagebar b")?.style.left,
    ).toBe("90%");
  });

  it("measures the change from the first reading of the window", () => {
    expect(usedChange([10, 12, 15])).toBe(5);
    expect(usedChange([15, 12, null])).toBeNull();
    // A mount that only appeared in the last buckets has no change over the
    // window, and naming one would be a rate nobody measured.
    expect(usedChange([null, null, null, 4, 5])).toBeNull();
    expect(usedChange([])).toBeNull();
  });

  // The stored gauge: a host that is switched off answers nothing in the
  // window, and the hub's last reading of each mount is then the true one.
  // A mount that stopped reporting while the host kept talking is retired,
  // and keeps its row without its numbers.
  it("falls back to each mount's stored reading, unless it is retired", () => {
    const at = "2026-08-10T02:00:00Z";
    const mount = (id: number, label: string, ts: string, used: number) => ({
      id,
      label,
      mountpoint: `/mnt/${label}`,
      device_id: null,
      ts,
      total: 100e9,
      used: used * 1e9,
      free: (100 - used) * 1e9,
    });
    render(
      <FilesystemTable
        rows={[
          mount(1, "pool", at, 87),
          mount(2, "old", "2026-08-09T02:00:00Z", 94),
        ]}
        metrics={null}
        lastSeen={at}
      />,
    );
    const pool = screen.getByText("/mnt/pool").closest("tr")!;
    expect(pool).toHaveTextContent("87%");
    expect(pool).toHaveTextContent("13 GB");
    const old = screen.getByText("/mnt/old").closest("tr")!;
    expect(old.textContent).toContain(ABSENT);
    expect(old.querySelector(".segbar")).toBeNull();
  });

  // A bare header row says nothing: unread and empty say which they are.
  it("says why there is no table rather than drawing its header alone", () => {
    const { rerender } = render(<FilesystemTable rows={null} metrics={null} />);
    expect(
      screen.getByText("No filesystems have been read yet."),
    ).toBeInTheDocument();
    rerender(<FilesystemTable rows={[]} metrics={null} />);
    expect(
      screen.getByText("This host reports no filesystems."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  // FUSE can report Bfree > Blocks: no Use% exists, so no 200% red bar.
  it("draws no meter for a negative capacity", () => {
    render(
      <FilesystemTable
        rows={mounts.slice(1, 2)}
        metrics={
          {
            ...sizes,
            columns: ["total", "used", "free"],
            series: [
              { key: { filesystem: "data" }, points: [[t0, 10, -20, 10]] },
            ],
          } as unknown as MetricsResponse
        }
      />,
    );
    expect(document.querySelector(".segbar")).toBeNull();
  });
});

describe("DriveRows", () => {
  const diskIo = {
    ...base,
    family: "disk_io",
    key_columns: ["device"],
    columns: [
      "read_bytes",
      "write_bytes",
      "io_util_pct",
      "r_await_ms",
      "w_await_ms",
      "read_ops",
      "write_ops",
    ],
    series: [
      {
        key: { device: "sda" },
        points: [[t0, 1000, 2000, 40, 1, 2, 10, 20]],
      },
      {
        key: { device: "sdb" },
        points: [[t0, 10, 20, 1, 3, 4, 1, 2]],
      },
    ],
  } as unknown as MetricsResponse;
  const group = STORAGE_GROUPS.find((g) => g.form === "drives")!;

  it("draws one row per drive, its figures above each column", () => {
    render(<DriveRows group={group} sources={{ diskIo }} />);
    const rows = screen.getAllByRole("row").slice(1);
    expect(
      rows.map((r) => within(r).getByRole("rowheader").textContent),
    ).toEqual(["sda", "sdb"]);
    expect(rows[0]).toHaveTextContent("1 kB/s · 2 kB/s");
    expect(rows[0]).toHaveTextContent("40% · peak 40%");
    expect(rows[1]).toHaveTextContent("4 ms · peak 4 ms");
  });

  // The device name is a name, not a link to a chart the row does not draw.
  it("hides no chart behind a drive's name", () => {
    render(<DriveRows group={group} sources={{ diskIo }} />);
    for (const header of screen.getAllByRole("rowheader")) {
      expect(within(header).queryByRole("button")).toBeNull();
    }
  });

  // sda is in md0, sdb in nothing; md0's check started mid-window, and an
  // event about another array and one of another type are not sda's.
  it("names a drive's array and marks that array's events on it", () => {
    const at = t0 + 30_000;
    render(
      <DriveRows
        group={group}
        sources={{
          diskIo,
          arrays: [mdArrayFixture({ name: "md0" })],
          events: [
            {
              at,
              severity: "info",
              label: "md0 check started",
              type: "mdraid",
              subject: "md0",
            },
            {
              at,
              severity: "info",
              label: "md9 check started",
              type: "mdraid",
              subject: "md9",
            },
            {
              at,
              severity: "critical",
              label: "oom",
              type: "oom_kill",
              subject: "md0",
            },
          ],
        }}
      />,
    );
    const [sda, sdb] = screen.getAllByRole("row").slice(1);
    expect(within(sda!).getByRole("rowheader")).toHaveTextContent("sdamd0");
    expect(within(sdb!).getByRole("rowheader")).toHaveTextContent(/^sdb$/);
    expect(sda!.querySelectorAll("[data-marker]")).toHaveLength(1);
    expect(sdb!.querySelectorAll("[data-marker]")).toHaveLength(0);
  });

  it("says why when no drive reported", () => {
    render(<DriveRows group={group} sources={{ diskIo: null }} />);
    expect(
      screen.getByText("No data has been read for this family yet."),
    ).toBeInTheDocument();
  });

  // A drive with no latency columns has no latency, not a 0 ms one.
  it("prints no latency for a drive that reported none", () => {
    const noAwait = {
      ...diskIo,
      columns: ["read_bytes", "write_bytes", "io_util_pct"],
      series: diskIo.series.map((s) => ({
        ...s,
        points: s.points.map((p) => p.slice(0, 4)),
      })),
    } as unknown as MetricsResponse;
    render(<DriveRows group={group} sources={{ diskIo: noAwait }} />);
    const row = screen.getAllByRole("row")[1]!;
    expect(row).toHaveTextContent(`${ABSENT} · peak ${ABSENT}`);
    expect(row).not.toHaveTextContent("Infinity");
  });

  it("expands each of a drive's cells as the cell draws it, one at a time", async () => {
    render(<DriveRows group={group} sources={{ diskIo }} />);
    const row = screen.getAllByRole("row")[2]!;
    const [io, util, lat] = within(row).getAllByRole("button");

    let opened = await expand(io!);
    // This drive's read and write, not sda's.
    expect(
      within(opened)
        .getAllByRole("row")
        .map((r) => r.textContent),
    ).toEqual([
      expect.stringMatching(/^Series/),
      expect.stringMatching(/^read/),
      expect.stringMatching(/^write/),
    ]);
    const title = () =>
      within(opened).getByRole("group").getAttribute("aria-label")!;
    const throughput = drawn(title());
    expect(throughput.mark).toBe("mirror");
    expect(throughput.series).toEqual(drawn("sdb throughput over time").series);
    // sda's peaks: the quiet drive does not fill its own figure.
    expect(throughput.mirrorPeak).toEqual({ up: 1000, down: 2000 });

    opened = await expand(util!);
    expect(document.querySelectorAll(".xp-row")).toHaveLength(1);
    expect(drawn(title())).toEqual(drawn("sdb utilisation over time"));
    expect(drawn(title())).toMatchObject({ mark: "area", min: 0, max: 100 });

    opened = await expand(lat!);
    // The column's scale, whichever drive sets it.
    expect(drawn(title())).toEqual(drawn("sdb latency over time"));
    expect(drawn(title())).toMatchObject({ mark: "line", min: 0, max: 4 });

    await collapse(lat!);
  });
});

function mdArrayFixture(over: Partial<MdArray> = {}): MdArray {
  return {
    name: "md2",
    level: "raid1",
    raid_disks: 2,
    degraded: 0,
    state: "clean",
    sync_action: "idle",
    progress: null,
    speed_bps: null,
    eta_s: null,
    mismatch_cnt: null,
    members: [
      { device: "sda1", state: "in_sync", slot: 0 },
      { device: "sdc1", state: "in_sync", slot: 1 },
    ],
    ts: "2026-11-28T13:00:00Z",
    stale: false,
    ...over,
  };
}

describe("MdArrays", () => {
  it("draws nothing on a host without arrays", () => {
    const { container } = render(<MdArrays rows={[]} />);
    expect(container).toBeEmptyDOMElement();
    const { container: none } = render(<MdArrays rows={null} />);
    expect(none).toBeEmptyDOMElement();
  });

  // The table's body rows, header left out.
  const rows = () => screen.getAllByRole("row").slice(1);

  it("puts each array on one table row, name first, in words not [UU]", () => {
    render(
      <MdArrays rows={[mdArrayFixture(), mdArrayFixture({ name: "md3" })]} />,
    );
    expect(
      screen.getAllByRole("columnheader").map((th) => th.textContent),
    ).toEqual([
      expect.stringContaining("Array"),
      expect.stringContaining("Disks"),
      expect.stringContaining("Members"),
      expect.stringContaining("Sync"),
      expect.stringContaining("ETA"),
      expect.stringContaining("Last sync"),
      expect.stringContaining("Mismatches"),
    ]);
    const [row] = rows();
    const cells = within(row!).getAllByRole("cell");
    // The state rides on the name, as Drive health's pill does.
    expect(cells[0]).toHaveTextContent("md2raid1healthy");
    expect(cells[1]).toHaveTextContent("2 / 2");
    expect(cells[2]).toHaveTextContent("sda1sdc1");
    expect(cells[5]).toHaveTextContent("–");
    expect(row).not.toHaveTextContent("[UU]");
    expect(row).not.toHaveClass("rail");
    expect(rows()).toHaveLength(2);
  });

  it("shows a check's progress, time left and mismatches so far", () => {
    render(
      <MdArrays
        now={new Date("2026-11-28T13:05:00Z")}
        rows={[
          mdArrayFixture({
            sync_action: "check",
            progress: 0.896,
            speed_bps: 98_697_216,
            eta_s: 6318,
            mismatch_cnt: 0,
          }),
        ]}
      />,
    );
    const [row] = rows();
    const cells = within(row!).getAllByRole("cell");
    expect(cells[0]).toHaveTextContent("checking");
    // The bar and its figure; the Last sync pill names the sync. (The
    // meter's label is screen-reader text.)
    expect(cells[3]).toHaveTextContent(/89%$/);
    // How long it has left, no clock time and no speed.
    expect(cells[4]).toHaveTextContent(/^1 h 45 min$/);
    expect(row).not.toHaveTextContent("MB/s");
    expect(cells[6]).toHaveTextContent("0");
    // A check needs no one: no rail.
    expect(row).not.toHaveClass("rail");
  });

  it("marks a rebuild yellow and names the disk it writes onto", () => {
    render(
      <MdArrays
        rows={[
          mdArrayFixture({
            degraded: 1,
            sync_action: "recover",
            progress: 0.173,
            members: [
              { device: "sda1", state: "in_sync", slot: 0 },
              { device: "sdb1", state: "faulty" },
              { device: "sdc1", state: "spare", slot: 1 },
            ],
          }),
        ]}
      />,
    );
    const [row] = rows();
    const cells = within(row!).getAllByRole("cell");
    expect(row).toHaveClass("rail-warning");
    expect(cells[0]).toHaveTextContent("rebuilding");
    expect(cells[1]).toHaveTextContent("1 / 2, no redundancy");
    // The disk it writes onto by colour and title, no third "rebuilding".
    expect(cells[2]).toHaveTextContent(/^sda1sdb1 faultysdc1$/);
    expect(
      within(cells[2]!).getByLabelText("sdc1, rebuilding onto this disk"),
    ).toHaveClass("rebuilding");
    expect(cells[3]).toHaveTextContent(/17%$/);
  });

  it("never rounds a running sync up to 100%, nor shows an old count", () => {
    render(
      <MdArrays
        rows={[
          mdArrayFixture({
            degraded: 1,
            sync_action: "recover",
            progress: 0.996,
            mismatch_cnt: 128,
            members: [
              { device: "sda1", state: "in_sync", slot: 0 },
              { device: "sdc1", state: "spare", slot: 1 },
            ],
          }),
        ]}
      />,
    );
    const cells = within(rows()[0]!).getAllByRole("cell");
    expect(cells[3]).toHaveTextContent(/99%$/);
    // A rebuild leaves the last check's count standing: not the rebuild's.
    expect(cells[6]).toHaveTextContent("–");
  });

  it("marks a degraded array nothing is fixing red, with its empty slot", () => {
    render(
      <MdArrays
        rows={[
          mdArrayFixture({
            degraded: 1,
            mismatch_cnt: 128,
            members: [{ device: "sda1", state: "in_sync", slot: 0 }],
          }),
        ]}
      />,
    );
    const [row] = rows();
    const cells = within(row!).getAllByRole("cell");
    expect(row).toHaveClass("rail-critical");
    expect(cells[0]).toHaveTextContent("degraded");
    expect(cells[2]).toHaveTextContent("slot 1 empty");
    expect(cells[3]).toHaveTextContent("no rebuild");
    expect(cells[6]).toHaveTextContent("128");
  });

  it("keeps a degraded array red while md only checks it", () => {
    render(
      <MdArrays
        rows={[
          mdArrayFixture({
            degraded: 1,
            sync_action: "check",
            progress: 0.12,
            members: [{ device: "sda1", state: "in_sync", slot: 0 }],
          }),
        ]}
      />,
    );
    const [row] = rows();
    const cells = within(row!).getAllByRole("cell");
    expect(row).toHaveClass("rail-critical");
    expect(cells[0]).toHaveTextContent("degraded");
    expect(cells[3]).toHaveTextContent(/12%$/);
  });

  it("calls a spare md has not taken a spare", () => {
    render(
      <MdArrays
        rows={[
          mdArrayFixture({
            degraded: 1,
            sync_action: "frozen",
            members: [
              { device: "sda1", state: "in_sync", slot: 0 },
              { device: "sdc1", state: "spare" },
            ],
          }),
        ]}
      />,
    );
    const cells = within(rows()[0]!).getAllByRole("cell");
    expect(cells[0]).toHaveTextContent("degraded");
    expect(cells[2]).toHaveTextContent("sda1sdc1 spare");
    expect(cells[3]).toHaveTextContent("rebuild not started");
  });

  it("keeps a quiet host's degraded array red", () => {
    render(
      <MdArrays
        rows={[
          mdArrayFixture({
            degraded: 1,
            stale: true,
            members: [{ device: "sda1", state: "in_sync", slot: 0 }],
          }),
        ]}
      />,
    );
    const [row] = rows();
    expect(row).toHaveClass("rail-critical");
    expect(within(row!).getAllByRole("cell")[0]).toHaveTextContent("degraded");
  });

  it("sorts the worst array first", () => {
    render(
      <MdArrays
        rows={[
          mdArrayFixture({ name: "md0" }),
          mdArrayFixture({ name: "md1", degraded: 1 }),
        ]}
      />,
    );
    expect(within(rows()[0]!).getAllByRole("cell")[0]).toHaveTextContent("md1");
  });

  it("draws no live progress for an array the host stopped reporting", () => {
    render(
      <MdArrays
        rows={[
          mdArrayFixture({
            sync_action: "check",
            progress: 0.4,
            stale: true,
            ts: new Date(Date.now() - 3 * 3600_000).toISOString(),
          }),
        ]}
      />,
    );
    const cells = within(rows()[0]!).getAllByRole("cell");
    expect(cells[0]).toHaveTextContent("no report");
    // Where the host stopped, not where the sync is: no bar, no time left.
    expect(cells[3]).toHaveTextContent(/^last report 3 h/);
    for (const i of [4, 6]) expect(cells[i]).toHaveTextContent("–");
  });

  const NOW = new Date("2026-11-29T12:00:00Z");
  const check = (over: Partial<MdSync> = {}): MdSync => ({
    name: "md2",
    action: "check",
    started_at: "2026-11-26T07:48:00Z",
    ended_at: "2026-11-26T12:00:00Z",
    progress: 1,
    completed: true,
    mismatch_cnt: 0,
    active_s: 0,
    ...over,
  });

  it("names the last sync, when it ended and how long it took", () => {
    render(
      <MdArrays
        now={NOW}
        rows={[
          mdArrayFixture({ last_sync: check() }),
          mdArrayFixture({
            name: "md3",
            last_sync: check({
              name: "md3",
              completed: false,
              progress: 0.624,
              ended_at: "2026-11-20T12:00:00Z",
            }),
          }),
          mdArrayFixture({
            name: "md4",
            sync_action: "recover",
            degraded: 1,
            last_sync: check({
              name: "md4",
              action: "recover",
              started_at: "2026-11-29T10:00:00Z",
              ended_at: null,
              completed: null,
            }),
          }),
          // Run in two slices days apart: the time md spent, not the days.
          mdArrayFixture({
            name: "md5",
            last_sync: check({
              name: "md5",
              started_at: "2026-11-20T12:00:00Z",
              ended_at: "2026-11-24T12:00:00Z",
              active_s: 9 * 3600,
            }),
          }),
          // A quiet host's open sync has no clock running on it.
          mdArrayFixture({
            name: "md6",
            stale: true,
            last_sync: check({
              name: "md6",
              started_at: "2026-11-01T10:00:00Z",
              ended_at: null,
              completed: null,
            }),
          }),
        ]}
      />,
    );
    // includes, not startsWith: a railed row opens on its severity's word.
    const lastSync = (name: string) =>
      within(rows().find((r) => r.textContent?.includes(name))!).getAllByRole(
        "cell",
      )[5];
    // Sorted by it, the oldest sync comes first.
    fireEvent.click(screen.getByRole("button", { name: /Last sync/ }));
    expect(rows()[0]).toHaveTextContent("md6");
    expect(lastSync("md2")).toHaveTextContent(/^check3 d ago · 4 h 12 min$/);
    // mdcheck runs a check a night at a time: paused, not failed.
    expect(lastSync("md3")).toHaveTextContent(/^checkpaused at 62% · 9 d ago$/);
    expect(lastSync("md4")).toHaveTextContent(/^rebuildstarted 2 h ago$/);
    expect(lastSync("md5")).toHaveTextContent(/^check5 d ago · 9 h$/);
    expect(lastSync("md6")).toHaveTextContent(/^checkno report$/);
  });

  it("draws the mismatch count over the range once a check found any", async () => {
    const window = {
      from: "2026-08-31T12:00:00Z",
      to: "2026-11-29T12:00:00Z",
    };
    render(
      <MdArrays
        now={NOW}
        rows={[
          // A new check is under way and has counted 300 so far: the figure
          // stays the last finished check's, where the line ends.
          mdArrayFixture({
            mismatch_cnt: 300,
            sync_action: "check",
            progress: 0.1,
          }),
          mdArrayFixture({ name: "md3", mismatch_cnt: 0 }),
        ]}
        syncs={{
          window,
          syncs: [
            check({ ended_at: "2026-08-01T00:00:00Z", mismatch_cnt: 8 }),
            check({ ended_at: "2026-11-26T12:12:00Z", mismatch_cnt: 12 }),
            check({ name: "md3", mismatch_cnt: 0 }),
          ],
        }}
      />,
    );
    const mismatches = (name: string) =>
      within(rows().find((r) => r.textContent?.startsWith(name))!).getAllByRole(
        "cell",
      )[6]!;
    // md2: the count, its steps, and +4 over the range.
    expect(mismatches("md2")).toHaveTextContent(/^12\+4$/);
    // md3 never found one: the digit alone.
    expect(mismatches("md3")).toHaveTextContent(/^0$/);
    expect(within(mismatches("md3")).queryByRole("button")).toBeNull();

    // Opened, the steps on the sparkline's own scale, 8 to 12 and not from 0.
    const button = within(mismatches("md2")).getByRole("button", {
      name: "Expand Mismatches: md2",
    });
    await expand(button);
    const figure = drawn("Mismatches: md2");
    expect(figure).toEqual(drawn("md2 mismatches over time"));
    expect(figure).toMatchObject({
      series: [{ color: "var(--st-warn)" }],
      mark: "area",
      min: 8,
      max: 12,
    });
    await collapse(button);
  });
});
