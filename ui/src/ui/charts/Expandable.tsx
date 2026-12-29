// A small chart that opens in place: pressing it draws the same series, on
// the same scale, across the full width under the row it stands in.
//
// The scope holds which chart is open and nothing else. The figure is drawn
// by the open Expandable itself, through a portal into its row's slot, from
// the props of its current render -- so a poll or a range change behind it
// redraws the open figure, and there is no copy of the data to go stale.
//
// The chart is the button, for the keyboard and a screen reader. A pointer
// need not hit it: a PressRow answers a press anywhere on the row when it is
// clear what will open, by pressing that button. What it opened closes on a
// press too, anywhere but on a control of its own (closeOnPress).
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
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
  /** The chart buttons the row holds, which decide what a press on it means. */
  charts: readonly HTMLElement[];
  /** Adds a chart button to the row; the answer takes it out again. */
  addChart: (button: HTMLElement) => () => void;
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
  const [charts, setCharts] = useState<readonly HTMLElement[]>([]);
  const addChart = useCallback((button: HTMLElement) => {
    setCharts((prev) => [...prev, button]);
    return () => setCharts((prev) => prev.filter((b) => b !== button));
  }, []);
  const value = useMemo(
    () => ({ id, slot, setSlot, charts, addChart }),
    [id, slot, charts, addChart],
  );
  return <RowContext value={value}>{children}</RowContext>;
}

/** What keeps its own press inside a pressable area. A tabindex of -1 only
 * lets a figure take the focus, and makes it no control. A form or a message
 * keeps the presses beside its controls too: a near miss would take away what
 * is being filled in or read. */
const INTERACTIVE =
  'a, button, input, select, textarea, label, summary, form, dialog, [role=button], [role=tooltip], [role=dialog], [role=alert], [popover], [tabindex]:not([tabindex="-1"]), [contenteditable]';

/** Whether a click landed on this area's own ground: on no control in it, and
 * not as the end of a text selection. */
function pressesGround(event: MouseEvent<HTMLElement>): boolean {
  const ground = event.currentTarget;
  const target = event.target as Element;
  // An open figure's events reach its row too, through the portal, though it
  // stands outside the row.
  if (!ground.contains(target)) return false;
  const control = target.closest(INTERACTIVE);
  if (control !== null && control !== ground && ground.contains(control))
    return false;
  const selection = window.getSelection();
  return !(
    selection?.isCollapsed === false &&
    selection.getRangeAt(0).intersectsNode(ground)
  );
}

/** Makes an element the ground of something open: a press on it closes that.
 * For the pointer only, like PressRow; Escape is the keyboard's way. */
export function closeOnPress(close: (ground: HTMLElement) => void) {
  return {
    "data-press": "open",
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (pressesGround(event)) close(event.currentTarget);
    },
  };
}

/** Presses a row's chart button for a pointer that hit the area around it. */
function pressChart(chart: HTMLElement, charts: readonly HTMLElement[]) {
  // The focus first, as pressing the button itself would leave it, so that
  // Escape closes what this opened. A chart too narrow a window hides takes
  // none; another of the row's stands in for it.
  focusFirst([chart, ...charts], { preventScroll: true });
  chart.click();
}

/**
 * The element an ExpandRow's cells stand in: a table row, or a card whose
 * children are the cells. With one chart in it a press anywhere opens that
 * chart; with several, a press in the cell holding one opens that one.
 *
 * For the pointer only, so the row takes no role and no tab stop: the chart
 * in it is the button.
 */
export function PressRow({
  as: Tag = "tr",
  onClose,
  ...rest
}: Omit<ComponentProps<"tr">, "ref" | "onClick"> & {
  as?: "tr" | "article";
  /** Given while the element itself is the opened area, as a card grown
   * around its lanes is: a press on its ground closes it. */
  onClose?: () => void;
}) {
  const charts = useContext(RowContext)?.charts ?? [];
  const press = (event: MouseEvent<HTMLElement>) => {
    // The chart's own button is no ground: its press has already toggled it.
    if (!pressesGround(event)) return;
    const target = event.target as Element;
    const cell = [...event.currentTarget.children].find((child) =>
      child.contains(target),
    );
    const chart =
      charts.length === 1
        ? charts[0]
        : charts.find((button) => cell?.contains(button));
    if (chart !== undefined) pressChart(chart, charts);
  };
  if (onClose !== undefined)
    return <Tag {...rest} {...closeOnPress(onClose)} />;
  if (charts.length === 0) return <Tag {...rest} />;
  // data-press: what index.css marks as the target, the row or its cells.
  return (
    <Tag
      {...rest}
      data-press={charts.length === 1 ? "row" : "cell"}
      onClick={press}
    />
  );
}

/** Focuses the first of these the browser accepts. focus() on one that is not
 * drawn at this window's width, or that has left the page, does nothing. */
export function focusFirst(
  candidates: Iterable<HTMLElement>,
  options?: FocusOptions,
): void {
  for (const element of candidates) {
    element.focus(options);
    if (document.activeElement === element) return;
  }
}

/** Where a row's open figure goes. Draws nothing while none is open. */
export function ExpandSlot(
  props: { as: "tr"; colSpan: number } | { as: "div" },
) {
  const scope = useContext(ScopeContext);
  const row = useContext(RowContext);
  if (scope === null || row === null || scope.open?.row !== row.id) return null;
  // The padding around the figure. A press inside the figure goes to the
  // Expandable that drew it, not here: events follow the portal.
  const ground = closeOnPress(() => {
    const chart = row.charts.find(
      (button) => button.getAttribute("aria-expanded") === "true",
    );
    if (chart !== undefined) pressChart(chart, row.charts);
  });
  return props.as === "tr" ? (
    <tr className="rowdetail xp-row">
      <td colSpan={props.colSpan} ref={row.setSlot} {...ground} />
    </tr>
  ) : (
    <div className="xp-block" ref={row.setSlot} {...ground} />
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
  const button = useRef<HTMLButtonElement>(null);
  useImperativeHandle(ref, () => button.current!);
  const addChart = useContext(RowContext)?.addChart;
  useEffect(() => addChart?.(button.current!), [addChart]);
  return (
    <button
      ref={button}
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
      onClose={(options) => {
        button.current?.focus(options);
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
  onClose,
}: Omit<ExpandableProps, "label" | "className" | "children"> & {
  /** Closes the figure and hands the focus back to its button. */
  onClose: (options?: FocusOptions) => void;
}) {
  const { ref, width } = useMeasuredWidth<HTMLDivElement>(FALLBACK_WIDTH);
  return (
    <div
      className="xp-fig"
      id={id}
      role="group"
      aria-label={title}
      // Focusable by a click, so Escape still reaches it after the reader has
      // selected text in the figure; not a Tab stop.
      tabIndex={-1}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key === "Escape") onClose();
      }}
      // Without the scroll: the button may stand in a column that is scrolled
      // out of view, and the table would jump sideways to it.
      {...closeOnPress(() => onClose({ preventScroll: true }))}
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
