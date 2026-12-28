// The mark of a host that is off and expected to be: flagged not always on,
// and silent. Not a third kind of SeverityMark: off is a state, not a
// severity, so it takes no status hue and must not rank or tint a row.
//
// Drawn here because iconoir has no power symbol. Its SystemShut is a closed
// ring around a bar, which at this size reads as InfoTip's (i). Same 24px box
// and round caps as the rest of the set.
//
// The span carries `title`, the svg cannot: an attribute there draws no
// tooltip. Unlike a severity's, this shape does not explain itself.
export function OffMark({ label }: { label: string }) {
  return (
    <span className="smark offmark" role="img" aria-label={label} title={label}>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M7 6a7.75 7.75 0 1 0 10 0" />
        <path d="M12 4v8" />
      </svg>
    </span>
  );
}
