// A small chart that opens in place: pressing it draws the same series, on
// the same scale, across the full width under the row it stands in.
//
// The scope holds which chart is open and nothing else. The figure is drawn
// by the open Expandable itself, through a portal into its row's slot, from
// the props of its current render -- so a poll or a range change behind it
// redraws the open figure, and there is no copy of the data to go stale.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import type { OverlaySeries } from "./Overlay";
import { ChartFigure } from "./ChartFigure";
import { peak } from "./scale";
import { useMeasuredWidth } from "./useMeasuredWidth";
import { InfoTip } from "../InfoTip";
import { ABSENT } from "../../lib/format";

const FIGURE_HEIGHT = 160;
/** Drawn at until the slot has been measured. */
const FALLBACK_WIDTH = 720;

interface OpenChart {
  row: string;
  chart: string;
}

interface ScopeValue {
  open: OpenChart | null;
  /** Opens this chart in place of whatever is open, or closes it. */
  toggle: (row: string, chart: string) => void;
  /** Closes the open chart if it is this one, or any of this row's when no
   * chart is named. */
  close: (row: string, chart?: string) => void;
}

interface RowValue {
  id: string;
  slot: HTMLElement | null;
  setSlot: (element: HTMLElement | null) => void;
}

const ScopeContext = createContext<ScopeValue | null>(null);
const RowContext = createContext<RowValue | null>(null);

/** One table or group of charts, of which at most one is open. */
export function ExpandScope({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<OpenChart | null>(null);
  const toggle = useCallback((row: string, chart: string) => {
    setOpen((prev) =>
      prev?.row === row && prev.chart === chart ? null : { row, chart },
    );
  }, []);
  const close = useCallback((row: string, chart?: string) => {
    setOpen((prev) =>
      prev?.row === row && (chart === undefined || prev.chart === chart)
        ? null
        : prev,
    );
  }, []);
  const value = useMemo(() => ({ open, toggle, close }), [open, toggle, close]);
  return (
    <ScopeContext value={value}>
      {/* A scope inside another scope's row has rows of its own. */}
      <RowContext value={null}>{children}</RowContext>
    </ScopeContext>
  );
}

/** One row of a scope: the charts in it open into its ExpandSlot. */
export function ExpandRow({
  rowKey,
  children,
}: {
  rowKey: string;
  children: ReactNode;
}) {
  // Qualified by the instance: a table without a rowKey numbers its rows from
  // zero in every group, and two rows sharing a key must not open together.
  const id = `${useId()}\u0000${rowKey}`;
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const close = useContext(ScopeContext)?.close;
  useEffect(() => () => close?.(id), [close, id]);
  const value = useMemo(() => ({ id, slot, setSlot }), [id, slot]);
  return <RowContext value={value}>{children}</RowContext>;
}

/** Where a row's open figure goes. Draws nothing while none is open. */
export function ExpandSlot(
  props: { as: "tr"; colSpan: number } | { as: "div" },
) {
  const scope = useContext(ScopeContext);
  const row = useContext(RowContext);
  if (scope === null || row === null || scope.open?.row !== row.id) return null;
  return props.as === "tr" ? (
    <tr className="rowdetail xp-row">
      <td colSpan={props.colSpan} ref={row.setSlot} />
    </tr>
  ) : (
    <div className="xp-block" ref={row.setSlot} />
  );
}

export interface ChartButtonProps {
  expanded: boolean;
  /** The id of what this opens, while it is on the page. */
  controls?: string;
  onToggle: () => void;
  label: string;
  className?: string;
  ref?: Ref<HTMLButtonElement>;
  /** The small chart. It IS the button. */
  children: ReactNode;
}

export function ChartButton({
  expanded,
  controls,
  onToggle,
  label,
  className,
  ref,
  children,
}: ChartButtonProps) {
  return (
    <button
      ref={ref}
      type="button"
      className={`chartwrap as-button${className ? ` ${className}` : ""}`}
      aria-expanded={expanded}
      aria-controls={controls}
      aria-label={label}
      onClick={onToggle}
      onKeyDown={(e) => {
        if (e.key === "Escape" && expanded) onToggle();
      }}
    >
      {children}
    </button>
  );
}

export interface ExpandableProps {
  /** Names the figure, and the button unless `label` overrides it. */
  title: string;
  /** What the chart measures, behind an (i) beside the figure's title. Given
   * only where the title is not enough. */
  about?: string;
  unit?: string;
  /** The series the small chart draws, in its colours. */
  series: OverlaySeries[];
  /** The small chart's own floor and ceiling. Absent, the figure scales from
   * zero to the data's peak. */
  min?: number;
  max?: number;
  filled?: boolean;
  stacked?: boolean;
  mirrored?: boolean;
  /** The peaks the small mirrored chart is scaled to, where it shares them
   * with its neighbours. Absent, the figure uses its own. */
  mirrorPeak?: { up: number; down: number };
  reference?: number;
  fmt?: (n: number | null) => string;
  tickBase?: 1000 | 1024;
  hideAxis?: boolean;
  /** The answered window, for the time axis. */
  window?: { from: string; to: string } | null;
  /** The button's accessible name. Defaults to `Expand {title}`; a list
   * passes one naming the row too. */
  label?: string;
  className?: string;
  /** Identifies the chart within its row. */
  id?: string;
  /** The small chart. It IS the button. */
  children: ReactNode;
}

export function Expandable(props: ExpandableProps) {
  const { title, label, className, id, children } = props;
  const ownId = useId();
  const chartId = id ?? ownId;
  const figureId = `${ownId}-figure`;
  const button = useRef<HTMLButtonElement>(null);

  const scope = useContext(ScopeContext);
  const row = useContext(RowContext);
  const [ownOpen, setOwnOpen] = useState(false);
  const hosted = scope !== null && row !== null;
  const open = hosted
    ? scope.open?.row === row.id && scope.open.chart === chartId
    : ownOpen;
  const toggle = () => {
    if (hosted) scope.toggle(row.id, chartId);
    else setOwnOpen(!ownOpen);
  };

  // The chart can leave a row that stays, when a poll brings no readings for
  // it. The row's id alone, not its context value: that one changes as the
  // slot attaches, and the cleanup would close the figure it just opened.
  const close = scope?.close;
  const rowId = row?.id;
  useEffect(() => {
    if (close === undefined || rowId === undefined) return;
    return () => close(rowId, chartId);
  }, [close, rowId, chartId]);

  const figure = open ? (
    <Figure
      {...props}
      id={figureId}
      onEscape={() => {
        button.current?.focus();
        toggle();
      }}
    />
  ) : null;

  return (
    <>
      <ChartButton
        ref={button}
        expanded={open}
        controls={open ? figureId : undefined}
        onToggle={toggle}
        label={label ?? `Expand ${title}`}
        className={className}
      >
        {children}
      </ChartButton>
      {hosted
        ? figure !== null && row.slot !== null
          ? createPortal(figure, row.slot)
          : null
        : figure}
    </>
  );
}

function Figure({
  id,
  title,
  about,
  unit,
  series,
  min = 0,
  max,
  filled,
  stacked,
  mirrored,
  mirrorPeak,
  reference,
  fmt,
  tickBase,
  hideAxis,
  window: answered = null,
  onEscape,
}: Omit<ExpandableProps, "label" | "className" | "children"> & {
  onEscape: () => void;
}) {
  const { ref, width } = useMeasuredWidth<HTMLDivElement>(FALLBACK_WIDTH);
  return (
    <div
      className="xp-fig"
      id={id}
      role="group"
      aria-label={title}
      // Focusable by a click, so Escape still reaches it after the reader has
      // pressed inside the figure; not a Tab stop.
      tabIndex={-1}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key === "Escape") onEscape();
      }}
    >
      <div className="xp-head">
        <h4>{title}</h4>
        {about !== undefined && <InfoTip text={about} label={title} />}
        {unit && <span className="u">{unit}</span>}
      </div>
      <div ref={ref}>
        <ChartFigure
          series={series}
          width={width}
          height={FIGURE_HEIGHT}
          min={min}
          max={max ?? peak(series, stacked, mirrored)}
          reference={reference}
          filled={filled}
          stacked={stacked}
          mirrored={mirrored}
          mirrorPeak={mirrorPeak}
          hideAxis={hideAxis}
          format={fmt ?? formatNumber}
          tickBase={tickBase}
          window={answered}
          label={title}
        />
      </div>
    </div>
  );
}

function formatNumber(v: number | null): string {
  if (v === null) return ABSENT;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}
