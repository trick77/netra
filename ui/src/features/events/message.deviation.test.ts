// The deviation kinds in the event log.
//
// The detail shapes here are the real ones: JudgeDeviation builds them from
// what internal/hub/store/deviationscan.go reads, and withReading
// (store/conditions.go) copies the keys rendered here into the opened and
// escalated events. A fixture that invented its own keys would pass while the
// page rendered blanks -- which is the failure the note at the top of
// message.test.ts records.
import { describe, expect, it } from "vitest";
import type { Event } from "../../lib/api";
import { CONDITION_EVENT_TYPES, KNOWN_EVENT_TYPES, messageOf } from "./message";

function deviation(
  type: string,
  detail: Record<string, unknown>,
  subject = "",
): Event {
  return {
    id: "e:1",
    host_id: 3,
    hostname: "web-01",
    ts: "2026-08-10T13:59:00Z",
    type,
    subject,
    detail,
    severity: "warning",
  };
}

describe("messageOf, stuck tasks", () => {
  it("names the tasks stuck when it opened", () => {
    const tasks = ["nfsd (pid 812)", "ls (pid 900)"];
    expect(
      messageOf(
        deviation("stuck-tasks", { transition: "opened", count: 5, tasks }),
      ),
    ).toBe("Stuck tasks — 5, longest nfsd (pid 812), ls (pid 900)");
    expect(
      messageOf(deviation("stuck-tasks", { transition: "opened", count: 1 })),
    ).toBe("Stuck tasks — 1");
  });

  it("says how long they hung once cleared", () => {
    expect(
      messageOf(
        deviation("stuck-tasks", {
          transition: "cleared",
          reason: "cleared",
          open_ms: 41 * 60_000,
        }),
      ),
    ).toBe("Stuck tasks cleared after 41 m");
  });
});

describe("messageOf, deviation conditions", () => {
  // THE WHOLE REASON THESE KINDS NAME THEIR NUMBERS. "Above normal" is not a
  // complete thought without the normal it is above, and that figure is
  // different on every subject and lives nowhere else once the condition
  // clears.
  it("names the reading and what normal is", () => {
    expect(
      messageOf(
        deviation(
          "temperature",
          {
            transition: "opened",
            value: 54.2,
            warn: 52,
            crit: 58,
            normal: 46.039215686,
            source: "baseline",
            unit: "C",
            span_days: 12,
          },
          "drivetemp/temp1/sda",
        ),
      ),
    ).toBe(
      "Temperature above normal — drivetemp/temp1/sda — 54.2 C, against a normal under 46 C",
    );
  });

  // The vendor's own limit and a calibrated threshold are different claims,
  // and an operator deciding whether to act reads them differently.
  it("says so when the hardware's own limit is what fired", () => {
    expect(
      messageOf(
        deviation(
          "temperature",
          {
            transition: "opened",
            value: 86,
            warn: 80,
            crit: 85,
            normal: 78,
            source: "device",
            unit: "C",
          },
          "nvme/Composite/nvme0n1",
        ),
      ),
    ).toBe(
      "Temperature above normal — nvme/Composite/nvme0n1 — 86 C, against its own limit of 85 C",
    );
  });

  // A unitless kind must not print a trailing space, and a whole number must
  // not grow a ".0".
  it("renders a unitless count without decoration", () => {
    expect(
      messageOf(
        deviation("processes", {
          transition: "opened",
          value: 1842,
          normal: 1210,
          source: "baseline",
        }),
      ),
    ).toBe("Process count above normal — 1842, against a normal under 1210");
  });

  it("still reports how long a cleared deviation was open", () => {
    expect(
      messageOf(
        deviation("load", {
          transition: "cleared",
          reason: "cleared",
          open_ms: 2_460_000,
        }),
      ),
    ).toBe("Load above normal cleared after 41 m");
  });

  // md_sync is what deviationscan.go adds while md arrays are at work: a scrub
  // waits on disks, and the wait counts as load.
  it("names the md arrays at work beside a load condition", () => {
    expect(
      messageOf(
        deviation("load", {
          transition: "escalated",
          from: "warning",
          md_sync: ["md1 check", "md2 check"],
        }),
      ),
    ).toBe(
      "Load above normal (md1 check, md2 check running) worsened from warning",
    );
    expect(
      messageOf(deviation("load", { transition: "opened", md_sync: [] })),
    ).toBe("Load above normal");
  });

  // A transition carrying no figures falls back to the bare label rather than
  // printing an empty clause after a dash.
  it("falls back to the label when the detail carried no reading", () => {
    expect(messageOf(deviation("load", { transition: "opened" }))).toBe(
      "Load above normal",
    );
  });

  // A kind missing from the dropdown list renders as a generic detail dump
  // instead of a sentence, so the list growing with the observers is the point.
  it("offers every deviation kind in the type filter", () => {
    for (const kind of ["temperature", "processes", "load"]) {
      expect(CONDITION_EVENT_TYPES).toContain(kind);
      expect(KNOWN_EVENT_TYPES).toContain(kind);
    }
  });
});

// A CPU temperature judged under load names the chip's line it crossed, never
// the learned normal it was not judged against.
describe("messageOf, a CPU temperature judged under load", () => {
  function busy(
    severity: "warning" | "critical",
    detail: Record<string, unknown>,
  ): Event {
    return {
      ...deviation(
        "temperature",
        { transition: "opened", severity, unit: "C", busy: true, ...detail },
        "coretemp/Package id 0",
      ),
      severity,
    };
  }

  it("names the max it is above, for a warning", () => {
    expect(
      messageOf(
        busy("warning", {
          value: 85,
          warn: 80,
          crit: 100,
          normal: 31,
          source: "device",
        }),
      ),
    ).toBe(
      "Temperature above normal — coretemp/Package id 0 — 85 C under load, above its 80 C max",
    );
  });

  it("names the chip's own limit, for a critical", () => {
    expect(
      messageOf(
        busy("critical", { value: 101, warn: 99, crit: 100, source: "device" }),
      ),
    ).toBe(
      "Temperature above normal — coretemp/Package id 0 — 101 C under load, past its 100 C limit",
    );
  });

  it("names the ceiling when the chip published no limit", () => {
    expect(
      messageOf(
        busy("critical", { value: 96, warn: 95, crit: 95, source: "baseline" }),
      ),
    ).toBe(
      "Temperature above normal — coretemp/Package id 0 — 96 C under load, past the 95 C ceiling",
    );
  });
});

// A load judged on the part CPU in use does not explain leads with the raw
// load5, then the judged part with its own normal in brackets, as the notifier
// words it. Without `load` the detail is a raw-load5 reading and reads as it
// always did.
describe("messageOf, a load judged on its unexplained part", () => {
  it("names the raw load, the unexplained part and the normal", () => {
    expect(
      messageOf(
        deviation("load", {
          transition: "opened",
          value: 19,
          load: 20,
          explained: 1,
          normal: 2,
          hour: 13,
          source: "baseline",
        }),
      ),
    ).toBe(
      "Load above normal — 20, 19 not explained by CPU (normally under 2 for that hour)",
    );
  });

  // Severity is judged on the smoothed value, which the event carries.
  it("prints the smoothed part severity was judged on", () => {
    expect(
      messageOf(
        deviation("load", {
          transition: "opened",
          value: 18,
          smoothed: 19,
          load: 20,
          explained: 2,
          normal: 2,
          hour: 13,
        }),
      ),
    ).toBe(
      "Load above normal — 20, 19 not explained by CPU (normally under 2 for that hour)",
    );
  });

  it("never prints more unexplained than the load itself", () => {
    expect(
      messageOf(
        deviation("load", {
          transition: "opened",
          value: 0,
          smoothed: 9,
          load: 7,
          explained: 7,
          normal: 2,
        }),
      ),
    ).toBe("Load above normal — 7, 7 not explained by CPU (normally under 2)");
  });

  it("drops the normal clause when the detail has none, and keeps md_sync", () => {
    expect(
      messageOf(
        deviation("load", {
          transition: "opened",
          value: 18.6,
          load: 20,
          explained: 1.4,
          md_sync: ["md1 check"],
        }),
      ),
    ).toBe(
      "Load above normal (md1 check running) — 20, 18.6 not explained by CPU",
    );
  });

  it("reads a raw-load5 detail as before", () => {
    expect(
      messageOf(
        deviation("load", {
          transition: "opened",
          value: 6,
          normal: 2,
          source: "baseline",
        }),
      ),
    ).toBe("Load above normal — 6, against a normal under 2");
  });
});

// An escalation says what it worsened to, when the event carries the reading
// of that moment; without one the sentence is as it always was.
describe("messageOf, an escalated deviation", () => {
  it("appends the load reading", () => {
    expect(
      messageOf(
        deviation("load", {
          transition: "escalated",
          from: "warning",
          value: 30,
          load: 34,
          explained: 4,
          normal: 2,
          hour: 13,
          source: "baseline",
        }),
      ),
    ).toBe(
      "Load above normal worsened from warning — 34, 30 not explained by CPU (normally under 2 for that hour)",
    );
  });

  it("appends a busy temperature's line", () => {
    expect(
      messageOf({
        ...deviation(
          "temperature",
          {
            transition: "escalated",
            from: "warning",
            severity: "critical",
            unit: "C",
            busy: true,
            value: 101,
            warn: 80,
            crit: 100,
            source: "device",
          },
          "coretemp/Package id 0",
        ),
        severity: "critical",
      }),
    ).toBe(
      "Temperature above normal — coretemp/Package id 0 worsened from warning — 101 C under load, past its 100 C limit",
    );
  });

  it("is unchanged without a reading", () => {
    expect(
      messageOf(
        deviation("load", { transition: "escalated", from: "warning" }),
      ),
    ).toBe("Load above normal worsened from warning");
    expect(
      messageOf(
        deviation(
          "temperature",
          { transition: "escalated", from: "warning" },
          "drivetemp/sda",
        ),
      ),
    ).toBe("Temperature above normal — drivetemp/sda worsened from warning");
  });
});
