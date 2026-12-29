// The window the fleet list is drawn over.
//
// Not in FleetPage.tsx, where it used to live: the container list needs it,
// and importing it from the page that imports that component is a cycle.
import type { Range } from "../../lib/range";

/**
 * The one window every row in the fleet is drawn over.
 *
 * Fixed rather than chosen. A range picker over a list of sparklines asks
 * the reader to set up the question before they can ask it, and the answer
 * they wanted -- is anything unusual right now -- has one sensible window.
 *
 * A day, matching what the same hosts are graphed over elsewhere, so the two
 * pictures can be read against each other. It costs a little resolution in
 * the fold: 288 five-minute buckets into 150 pixels averages roughly 1.9 of
 * them per column, where 12h is about one.
 */
export const FLEET_RANGE: Range = "24h";
