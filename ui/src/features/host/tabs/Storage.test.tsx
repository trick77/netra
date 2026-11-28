import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MdArray, MetricsResponse } from "../../../lib/api";
import { ABSENT } from "../../../lib/format";
import { STORAGE_GROUPS } from "../chartSpecs";
import { DriveRows, FilesystemTable, MdArrays } from "./Storage";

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

  // 96% is red on a 250 GB root and on a 4 TB array alike: the figure
  // answers "what does this number say", and the bytes beside it say the rest.
  it("reddens the figure of every mount at 96%, whatever its size", () => {
    const at96 = (used: number, free: number) => [t0, used + free, used, free];
    render(
      <FilesystemTable
        rows={mounts.slice(0, 2)}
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
      />,
    );
    for (const label of ["root", "data"]) {
      const meter = screen
        .getByText(label, { selector: ".lab" })
        .closest(".mrow") as HTMLElement;
      expect(meter.querySelector(".val")).toHaveClass("st-crit");
    }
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

  // The enlarged cell keeps its range picker: the spec at another range,
  // narrowed to this drive and drawn in the same colours.
  it("widens a drive's cell to that drive alone", async () => {
    const fetchFamily = vi.fn().mockResolvedValue(diskIo);
    render(
      <DriveRows group={group} sources={{ diskIo, fetchFamily }} range="1h" />,
    );
    await userEvent.click(
      screen.getByRole("button", {
        name: "Disk throughput: sdb: open the chart",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    // The rail asks for the other ranges of the same family...
    await waitFor(() =>
      expect(fetchFamily).toHaveBeenCalledWith("disk_io", "6h"),
    );
    // ...and the dialog names this drive's read and write, not sda's
    await userEvent.click(
      within(dialog).getByRole("button", { name: /last 6h$/ }),
    );
    await waitFor(() =>
      expect(
        within(dialog)
          .getAllByRole("row")
          .map((r) => r.textContent),
      ).toEqual([
        expect.stringMatching(/^Series/),
        expect.stringMatching(/^read/),
        expect.stringMatching(/^write/),
      ]),
    );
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

  const rows = () =>
    screen
      .getAllByRole("listitem")
      .filter((li) => li.classList.contains("mdrow"));

  it("says a healthy array is healthy, in words, not [UU]", () => {
    render(
      <MdArrays rows={[mdArrayFixture(), mdArrayFixture({ name: "md3" })]} />,
    );
    const [row] = rows();
    expect(row).toHaveTextContent("Healthy");
    expect(row).toHaveTextContent("RAID 1 · 2 of 2 disks");
    expect(row).toHaveTextContent("Idle");
    expect(row).not.toHaveTextContent("[UU]");
    expect(
      within(screen.getByRole("list", { name: "md2 members" })).getAllByRole(
        "listitem",
      ),
    ).toHaveLength(2);
    expect(screen.getByLabelText("Arrays summary")).toHaveTextContent(
      "2 healthy",
    );
  });

  it("shows a check's progress, speed, end and mismatches so far", () => {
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
    expect(row).toHaveTextContent("Checking");
    expect(row).toHaveTextContent("Consistency check89.6 %");
    expect(row).toHaveTextContent("98.7 MB/s");
    // A weekday may lead the time where midnight falls in between.
    expect(row).toHaveTextContent(/ETA (\w{3} )?\d\d:\d\d · 1 h 45 min left/);
    expect(row).toHaveTextContent("0 mismatches so far");
    expect(
      screen.getByRole("progressbar", { name: "md2 Consistency check" }),
    ).toHaveAttribute("aria-valuenow", "90");
  });

  it("marks a rebuild yellow and says the redundancy is gone until it ends", () => {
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
    expect(row).toHaveClass("warn");
    expect(row).toHaveTextContent("Rebuilding");
    expect(row).toHaveTextContent("1 of 2 disks");
    expect(row).toHaveTextContent("Rebuild onto sdc1");
    expect(row).toHaveTextContent("sdb1faulty");
    expect(row).toHaveTextContent("sdc1rebuilding");
    expect(row).toHaveTextContent("no redundancy until done");
    expect(screen.getByLabelText("Arrays summary")).toHaveTextContent(
      "1 rebuilding",
    );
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
    expect(row).toHaveClass("crit");
    expect(row).toHaveTextContent("Degraded");
    expect(row).toHaveTextContent("slot 1 empty");
    expect(row).toHaveTextContent("No rebuild running");
    expect(screen.queryByRole("progressbar")).toBeNull();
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
    expect(row).toHaveClass("crit");
    expect(row).toHaveTextContent("Degraded");
    expect(row).toHaveTextContent("Consistency check12.0 %");
    expect(row).toHaveTextContent("no rebuild running");
    expect(row).not.toHaveTextContent("redundancy until done");
  });

  it("says a rebuild has not started when a spare waits", () => {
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
    const [row] = rows();
    expect(row).toHaveTextContent("sdc1spare");
    expect(row).toHaveTextContent(
      /^.*Rebuild not started: a spare is attached/,
    );
    expect(row).not.toHaveTextContent("mdadm --add");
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
    expect(row).toHaveClass("crit");
    expect(row).toHaveTextContent("Degraded");
    expect(row).toHaveTextContent("Last reported");
  });

  it("says what the last check found on an idle array", () => {
    render(<MdArrays rows={[mdArrayFixture({ mismatch_cnt: 128 })]} />);
    expect(
      screen.getByText("128 sectors mismatched in the last check"),
    ).toBeInTheDocument();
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
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(rows()[0]).toHaveTextContent("No report");
    expect(
      screen.getByText(/^Last reported 3 h .*consistency check at 40\.0 %/),
    ).toBeInTheDocument();
  });
});
