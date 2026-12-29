// An event's severity by shape as well as hue, the same marks the charts draw.
import type { TimedEvent } from "./charts/cursor";
import { SeverityMark } from "./SeverityMark";

export function EventGlyph({ severity }: { severity: TimedEvent["severity"] }) {
  if (severity === "info")
    return <span className="evinfo" role="img" aria-label="info" />;
  return <SeverityMark kind={severity} />;
}
