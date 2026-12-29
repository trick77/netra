// How far the hub's clock is ahead of the browser's, in ms. The hub stamps
// received_at, so a host's age is only right on the hub's clock: a browser
// ten minutes fast would otherwise call every host offline.
let offsetMs = 0;

/**
 * Learns the offset from a response's Date header. A missing or unreadable
 * header keeps the last known offset. The header has second resolution, which
 * does not matter against the 180 s threshold it is used for.
 */
export function noteServerDate(
  header: string | null,
  receivedAt: number = Date.now(),
): void {
  if (header === null) return;
  const serverMs = Date.parse(header);
  if (Number.isNaN(serverMs)) return;
  offsetMs = serverMs - receivedAt;
}

/** Hub minus browser: add it to a browser time to get the hub's. */
export function clockOffsetMs(): number {
  return offsetMs;
}

/** The offset is module state, so tests have to put it back. */
export function resetClockForTest(): void {
  offsetMs = 0;
}
