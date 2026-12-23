// The host's events as the Overview tells them: one line per thing that
// happened. An apt run writes an event per package, so a dist-upgrade took
// every slot of the Events card and drew a marker per package at one x.
import type { Event } from "../../lib/api";
import { messageOf, packagesOmitted } from "../events/message";

export interface EventItem {
  /** The newest event of the item, the one a mute or a key is taken from. */
  event: Event;
  /** What happened, in one sentence. */
  text: string;
  /** The same in few words, for a label on the time axis. */
  short: string;
}

/** Package events further apart than this are two runs. */
const RUN_MS = 60 * 60 * 1000;
/** How many packages a folded line names. */
const NAMED = 3;

const VERB: Record<string, string> = {
  install: "installed",
  remove: "removed",
  upgrade: "upgraded",
};

/** Newest first, each run of consecutive package events folded into one. */
export function foldPackageRuns(events: readonly Event[]): EventItem[] {
  const sorted = [...events].sort(
    (a, b) => Date.parse(b.ts) - Date.parse(a.ts),
  );
  const out: EventItem[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const first = sorted[i]!;
    const run = [first];
    if (first.type === "package") {
      while (
        sorted[i + 1]?.type === "package" &&
        Date.parse(first.ts) - Date.parse(sorted[i + 1]!.ts) <= RUN_MS
      )
        run.push(sorted[++i]!);
    }
    out.push(itemOf(run));
  }
  return out;
}

function actionOf(event: Event): string {
  const detail = event.detail as Record<string, unknown> | null | undefined;
  return typeof detail?.action === "string" ? detail.action : "";
}

function itemOf(run: readonly Event[]): EventItem {
  const event = run[0]!;
  // The hub leaves most of a large run out and says how many (`more`).
  const count = run.reduce((n, e) => n + 1 + packagesOmitted(e), 0);
  if (count === 1) {
    const text = messageOf(event);
    return { event, text, short: text };
  }
  const actions = new Set(run.map(actionOf));
  const verb =
    (actions.size === 1 ? VERB[[...actions][0]!] : undefined) ?? "changed";
  const names = [...new Set(run.map((e) => e.subject ?? ""))]
    .filter((name) => name !== "")
    .slice(0, NAMED);
  const rest = count - names.length;
  const short = `${count} packages ${verb}`;
  return {
    event,
    short,
    text:
      names.length === 0
        ? short
        : `${short}: ${names.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`,
  };
}
