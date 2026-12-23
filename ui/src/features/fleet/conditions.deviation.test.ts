// The deviation kinds as the fleet list renders them.
//
// The detail shapes are the real ones: judgeDeviation builds them in
// internal/hub/store/deviationscan.go. A fixture with invented keys would pass
// while the page rendered a row with no numbers in it, which for these kinds is
// a row that says nothing -- "above normal" is not a complete thought without
// the normal it is above.
import { describe, expect, it } from "vitest";
import { catalogueOf, hostConditions } from "./conditions";
import type { ConditionKindInfo, ConditionRow } from "../../lib/api";

const NOW = new Date("2026-08-12T12:00:00Z");

const KINDS: ConditionKindInfo[] = [
  { kind: "silent", label: "Stopped reporting", severity: "critical" },
  {
    kind: "temperature",
    label: "Temperature above normal",
    severity: "warning",
  },
  {
    kind: "processes",
    label: "Process count above normal",
    severity: "warning",
  },
  { kind: "load", label: "Load above normal", severity: "warning" },
];

const CATALOGUE = catalogueOf(KINDS);

function deviationRow(
  kind: string,
  detail: Record<string, unknown>,
  subject = "",
): ConditionRow {
  return {
    id: 1,
    host_id: 1,
    hostname: "web-01",
    kind,
    subject,
    severity: "warning",
    opened_ts: "2026-08-12T09:46:00Z",
    opened_at_least: true,
    detail,
    measured_ts: "2026-08-12T11:59:30Z",
    stale: false,
  };
}

function sentence(rows: ConditionRow[]): string {
  const out = hostConditions(rows, CATALOGUE, NOW);
  return out.length === 0 ? "" : String(out[0].what);
}

describe("the stuck-tasks condition", () => {
  it("counts them and names the longest stuck", () => {
    expect(
      sentence([
        deviationRow("stuck-tasks", {
          count: 5,
          tasks: ["nfsd (pid 812)", "ls (pid 900)"],
        }),
      ]),
    ).toBe("5 stuck tasks — nfsd (pid 812), ls (pid 900)");
    expect(sentence([deviationRow("stuck-tasks", { count: 1 })])).toBe(
      "1 stuck task",
    );
  });

  it("still appears when its detail is lost", () => {
    expect(sentence([deviationRow("stuck-tasks", {})])).toBe("stuck tasks");
  });
});

describe("the deviation conditions", () => {
  it("names the sensor, its reading, and what it normally reads", () => {
    expect(
      sentence([
        deviationRow(
          "temperature",
          {
            value: 61,
            warn: 52,
            crit: 58,
            normal: 46,
            source: "baseline",
            unit: "C",
            chip: "drivetemp",
            span_days: 12,
          },
          "drivetemp/temp1/sda",
        ),
      ]),
    ).toBe("drivetemp/temp1/sda is 61 C — normally under 46 C");
  });

  // A host-wide kind has no subject to name, so the sentence names the
  // quantity: "is 1842" alone says nothing.
  it("names the quantity of a host-wide kind", () => {
    expect(
      sentence([
        deviationRow("processes", {
          value: 1842,
          warn: 1400,
          crit: 1600,
          normal: 1210,
          source: "baseline",
        }),
      ]),
    ).toBe("Process count is 1842 — normally under 1210");
  });

  // Load raised while a scrub runs says so: the I/O wait is the load.
  it("names the md arrays at work beside the load", () => {
    expect(
      sentence([
        deviationRow("load", {
          value: 9,
          normal: 1.5,
          source: "baseline",
          md_sync: ["md1 check"],
        }),
      ]),
    ).toBe("Load is 9 — normally under 1.5; md1 check running");
  });

  it("names the hardware's own limit when that is what fired", () => {
    expect(
      sentence([
        deviationRow(
          "temperature",
          {
            value: 86,
            warn: 80,
            crit: 85,
            normal: 78,
            source: "device",
            unit: "C",
            chip: "nvme",
          },
          "nvme/Composite/nvme0n1",
        ),
      ]),
    ).toBe("nvme/Composite/nvme0n1 is 86 C — past its 85 C limit");
  });

  // The same judgement the disk row makes: a reading on a machine that is off
  // is still that reading, and the tense stops it claiming to describe now.
  it("shifts to the past tense on a host that has stopped reporting", () => {
    const rows = [
      deviationRow("silent", {}),
      deviationRow("load", {
        value: 14.2,
        warn: 8,
        crit: 10,
        normal: 6.1,
        source: "baseline",
      }),
    ];
    rows[0] = { ...rows[0], kind: "silent", severity: "critical" };

    const out = hostConditions(rows, CATALOGUE, NOW);
    const load = out.find((c) => c.kind === "load");
    expect(String(load?.what)).toBe("Load was 14.2 — normally under 6.1");
  });

  // No meter, deliberately: a reading against a per-subject threshold is not a
  // proportion of anything, and a meter would invent a full scale.
  it("offers no meter and links to the tab holding the series", () => {
    const out = hostConditions(
      [
        deviationRow("load", {
          value: 14.2,
          normal: 6.1,
          source: "baseline",
        }),
      ],
      CATALOGUE,
      NOW,
    );
    expect(out[0].evidence).toBeNull();
    expect(out[0].tab).toBe("system");
  });

  // A row whose detail lost its reading STILL APPEARS, named by the catalogue.
  //
  // Dropping it would be the failure this module exists to prevent: the kind is
  // in the `written` set, so the catch-all that rescues unrecognised kinds does
  // not run for it either, and the host would read clean on the fleet page
  // while the hub had a condition open on it.
  it("still shows a row carrying no reading, named by the catalogue", () => {
    expect(sentence([deviationRow("load", { normal: 6.1 })])).toBe(
      "Load above normal",
    );
  });

  // One row per kind, with a count of the rest -- the same shape the drive row
  // uses. A host with three hot drives is three things wrong, and collapsing to
  // the worst alone loses the other two silently.
  it("counts the other sensors over their own lines", () => {
    const rows = [
      deviationRow(
        "temperature",
        { value: 61, normal: 46, source: "baseline", unit: "C" },
        "drivetemp/temp1/sda",
      ),
      deviationRow(
        "temperature",
        { value: 57, normal: 45, source: "baseline", unit: "C" },
        "drivetemp/temp1/sdb",
      ),
      deviationRow(
        "temperature",
        { value: 55, normal: 44, source: "baseline", unit: "C" },
        "drivetemp/temp1/sdc",
      ),
    ];
    const out = hostConditions(rows, CATALOGUE, NOW);
    expect(out).toHaveLength(1);
    expect(String(out[0].what)).toBe(
      "drivetemp/temp1/sda is 61 C — normally under 46 C (+2 more)",
    );
  });
});

// A CPU temperature judged under load names the chip's line it crossed, never
// the learned normal it was not judged against.
describe("a CPU temperature judged under load", () => {
  function busyRow(
    severity: "warning" | "critical",
    detail: Record<string, unknown>,
  ): ConditionRow {
    return {
      ...deviationRow(
        "temperature",
        { unit: "C", chip: "coretemp", busy: true, ...detail },
        "coretemp/Package id 0",
      ),
      severity,
    };
  }

  it("names the max it is above, for a warning", () => {
    expect(
      sentence([
        busyRow("warning", {
          value: 85,
          warn: 80,
          crit: 100,
          normal: 31,
          source: "device",
        }),
      ]),
    ).toBe("coretemp/Package id 0 is 85 C — under load, above its 80 C max");
  });

  it("names the chip's own limit, for a critical", () => {
    expect(
      sentence([
        busyRow("critical", {
          value: 101,
          warn: 99,
          crit: 100,
          source: "device",
        }),
      ]),
    ).toBe("coretemp/Package id 0 is 101 C — under load, past its 100 C limit");
  });

  it("names the ceiling when the chip published no limit", () => {
    expect(
      sentence([
        busyRow("critical", {
          value: 96,
          warn: 95,
          crit: 95,
          source: "baseline",
        }),
      ]),
    ).toBe("coretemp/Package id 0 is 96 C — under load, past the 95 C ceiling");
  });
});

// A load judged on the part CPU in use does not explain leads with the raw
// load5, then the judged part with its own normal in brackets, as the notifier
// words it. Without `load` the detail is a raw-load5 reading and reads as it
// always did.
describe("a load judged on its unexplained part", () => {
  it("names the raw load, the unexplained part and the normal", () => {
    expect(
      sentence([
        deviationRow("load", {
          value: 19,
          load: 20,
          explained: 1,
          normal: 2,
          hour: 13,
          source: "baseline",
        }),
      ]),
    ).toBe(
      "Load is 20 — 19 not explained by CPU (normally under 2 at this hour)",
    );
  });

  // Severity is judged on the smoothed value; the instantaneous one can sit
  // far below it on a row that is still open.
  it("prints the smoothed part severity was judged on", () => {
    expect(
      sentence([
        deviationRow("load", {
          value: 18,
          smoothed: 19,
          load: 20,
          explained: 2,
          normal: 2,
          hour: 13,
        }),
      ]),
    ).toBe(
      "Load is 20 — 19 not explained by CPU (normally under 2 at this hour)",
    );
  });

  it("never prints more unexplained than the load itself", () => {
    expect(
      sentence([
        deviationRow("load", {
          value: 0,
          smoothed: 9,
          load: 7,
          explained: 7,
          normal: 2,
        }),
      ]),
    ).toBe("Load is 7 — 7 not explained by CPU (normally under 2)");
  });

  it("drops the normal clause when the detail has none", () => {
    expect(
      sentence([
        deviationRow("load", { value: 18.6, load: 20, explained: 1.4 }),
      ]),
    ).toBe("Load is 20 — 18.6 not explained by CPU");
  });

  it("keeps the md arrays at work", () => {
    expect(
      sentence([
        deviationRow("load", {
          value: 19,
          load: 20,
          explained: 1,
          normal: 2,
          md_sync: ["md1 check"],
        }),
      ]),
    ).toBe(
      "Load is 20 — 19 not explained by CPU (normally under 2); md1 check running",
    );
  });

  it("reads a raw-load5 detail as before", () => {
    expect(sentence([deviationRow("load", { value: 6, normal: 2 })])).toBe(
      "Load is 6 — normally under 2",
    );
  });
});
