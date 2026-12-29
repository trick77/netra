import { WarningTriangle } from "iconoir-react";
import type { Poll } from "../lib/poll";
import { Button } from "./Button";
import { EmptyState } from "./EmptyState";

/**
 * What a failed poll looks like, on every page that polls.
 *
 * With nothing to show, an error with a retry: an empty list would claim the
 * hub answered. With data, one line above it: the last readings stay, and the
 * page says they have stopped moving. Nothing while the poll is well.
 *
 * A 401 is a routing decision, not something to draw: the caller leaves it out.
 */
export function PollNotice({
  poll: { data, error, refresh },
}: {
  poll: Pick<Poll<unknown>, "data" | "error" | "refresh">;
}) {
  if (error === null) return null;
  if (data === null) {
    return (
      <div role="alert">
        <EmptyState
          icon={WarningTriangle}
          title="This page could not be loaded"
          body={error.message}
          action={<Button onClick={refresh}>Retry</Button>}
        />
      </div>
    );
  }
  return (
    <p className="note" role="alert">
      These readings have stopped refreshing: {error.message}
    </p>
  );
}
