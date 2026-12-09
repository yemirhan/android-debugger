import React, { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { firstIndexAfter, shortTime, type LogRow } from '../../lib/log-filter';
import { countWrappedRows, wrapMessage } from '../../lib/log-wrap';

/** Height of one text line. An entry is as tall as the lines it shows. */
export const LOG_ROW_HEIGHT = 22;
/** Taller entries are cut here in the list; the detail pane has the full text. */
const MAX_ENTRY_ROWS = 40;
/** Message width in characters until the list has been measured. */
const DEFAULT_COLUMNS = 100;
const MIN_COLUMNS = 20;
const RULER_TEXT = '0'.repeat(50);

const OVERSCAN = 16;
/** Distance from the bottom (px) that still counts as "at the latest line". */
const BOTTOM_SLACK = 4;

/**
 * Scroll state survives unmounting, so coming back to the Logs tab lands where
 * the user left it: still following, or on the same line.
 */
const memory = {
  following: true,
  anchorSeq: -1,
  anchorOffset: 0,
  /** Seq of the newest row when the user stopped following. */
  seenSeq: -1,
};

const rowCounts = new WeakMap<LogRow, { columns: number; count: number }>();

/** Display rows an entry's message takes when wrapped to `columns`. */
function wrappedRows(row: LogRow, columns: number): number {
  const cached = rowCounts.get(row);
  if (cached && cached.columns === columns) return cached.count;
  const count = countWrappedRows(row.message, columns);
  rowCounts.set(row, { columns, count });
  return count;
}

function rowHeight(row: LogRow, columns: number): number {
  return Math.min(wrappedRows(row, columns), MAX_ENTRY_ROWS) * LOG_ROW_HEIGHT;
}

/** Index of the row covering vertical position `y` (offsets[i] is the top of row i). */
function indexAtOffset(offsets: Float64Array, y: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= y) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, Math.min(lo, offsets.length - 2));
}

const MESSAGE_CLASS: Record<string, string> = {
  V: 'text-text-muted',
  D: 'text-text-primary',
  I: 'text-text-primary',
  W: 'text-log-warn',
  E: 'text-log-error',
  F: 'text-log-fatal',
  S: 'text-text-muted',
};

interface LogListProps {
  rows: readonly LogRow[];
  selectedSeq: number | null;
  onSelect: (row: LogRow | null) => void;
  showPid: boolean;
  /** Rendered instead of rows when there are none. */
  empty?: React.ReactNode;
  /** Hide the "jump to latest" pill (e.g. while paused, which has its own). */
  suppressJumpPill?: boolean;
}

/**
 * Terminal-style, windowed log view: newest line at the bottom, follows new
 * lines until the user scrolls up, and only renders the rows in view.
 */
export function LogList({ rows, selectedSeq, onSelect, showPid, empty, suppressJumpPill }: LogListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [following, setFollowingState] = useState(memory.following);
  const followingRef = useRef(memory.following);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(600);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  // How many characters fit in the message column. A hidden row with the
  // real layout is measured, so this follows the window, the pid column and
  // the font without repeating their sizes here.
  const rulerRef = useRef<HTMLSpanElement>(null);
  const [columns, setColumns] = useState(DEFAULT_COLUMNS);
  useLayoutEffect(() => {
    const cell = rulerRef.current;
    const sample = cell?.firstElementChild;
    if (!cell || !sample) return;
    const measure = () => {
      const charWidth = sample.getBoundingClientRect().width / RULER_TEXT.length;
      const width = cell.getBoundingClientRect().width;
      if (charWidth > 0 && width > 0) setColumns(Math.max(MIN_COLUMNS, Math.floor((width - 0.5) / charWidth)));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(cell);
    measure();
    let alive = true;
    document.fonts?.ready.then(() => alive && measure());
    return () => {
      alive = false;
      observer.disconnect();
    };
  }, [showPid]);

  // Top of every row, plus the total height as the last element.
  const offsets = useMemo(() => {
    const result = new Float64Array(rows.length + 1);
    for (let i = 0; i < rows.length; i++) result[i + 1] = result[i] + rowHeight(rows[i], columns);
    return result;
  }, [rows, columns]);
  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;

  const setFollowing = useCallback((next: boolean) => {
    if (followingRef.current === next) return;
    followingRef.current = next;
    memory.following = next;
    if (!next) {
      const current = rowsRef.current;
      memory.seenSeq = current.length > 0 ? current[current.length - 1].seq : -1;
    }
    setFollowingState(next);
  }, []);

  const rememberAnchor = (el: HTMLDivElement) => {
    const current = rowsRef.current;
    if (current.length === 0) return;
    const top = indexAtOffset(offsetsRef.current, el.scrollTop);
    memory.anchorSeq = current[top].seq;
    memory.anchorOffset = el.scrollTop - offsetsRef.current[top];
  };

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setScrollTop(el.scrollTop);
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK;
    setFollowing(atBottom);
    if (!atBottom) rememberAnchor(el);
  };

  // Scrolling up stops following at once, even if a batch lands before the
  // scroll event does.
  const handleWheel = (event: React.WheelEvent) => {
    if (event.deltaY < 0 && followingRef.current) setFollowing(false);
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setViewport(el.clientHeight));
    observer.observe(el);
    setViewport(el.clientHeight);
    return () => observer.disconnect();
  }, []);

  // Keep the view pinned: to the bottom while following, otherwise to the
  // line being read, so lines evicted above never shift it.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (followingRef.current) {
      const bottom = Math.max(0, offsets[rows.length] - el.clientHeight);
      if (Math.abs(el.scrollTop - bottom) > 1) el.scrollTop = bottom;
    } else if (memory.anchorSeq >= 0) {
      const index = firstIndexAfter(rows, memory.anchorSeq - 1);
      const target = offsets[Math.min(index, rows.length)] + memory.anchorOffset;
      if (Math.abs(el.scrollTop - target) > 1) el.scrollTop = target;
    }
    setScrollTop(el.scrollTop);
  }, [rows, offsets, viewport]);

  const jumpToLatest = useCallback(() => {
    setFollowing(true);
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [setFollowing]);

  const selectedIndex = selectedSeq === null ? -1 : indexOfSeq(rows, selectedSeq);

  const handleKeyDown = (event: React.KeyboardEvent) => {
    const el = scrollRef.current;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (rows.length === 0) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const base = selectedIndex >= 0 ? selectedIndex : delta > 0 ? -1 : rows.length;
      const next = Math.min(rows.length - 1, Math.max(0, base + delta));
      onSelect(rows[next]);
      if (el) {
        const top = offsets[next];
        const bottom = offsets[next + 1];
        if (top < el.scrollTop) el.scrollTop = top;
        else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
      }
    } else if (event.key === 'End') {
      event.preventDefault();
      jumpToLatest();
    } else if (event.key === 'Home') {
      event.preventDefault();
      setFollowing(false);
      if (el) el.scrollTop = 0;
    } else if (event.key === 'Escape' && selectedSeq !== null) {
      onSelect(null);
    }
  };

  const total = rows.length;
  const start = total === 0 ? 0 : Math.max(0, indexAtOffset(offsets, scrollTop) - OVERSCAN);
  const end = total === 0 ? 0 : Math.min(total, indexAtOffset(offsets, scrollTop + viewport) + 1 + OVERSCAN);
  const visible = rows.slice(start, end);
  const newCount = following ? 0 : total - firstIndexAfter(rows, memory.seenSeq);

  return (
    <div className="relative flex-1 min-h-0">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onKeyDown={handleKeyDown}
        tabIndex={0}
        role="log"
        aria-label="Log lines"
        data-following={following}
        className="absolute inset-0 overflow-y-auto overflow-x-hidden outline-none"
      >
        <div aria-hidden className="flex gap-3 px-3 font-mono text-xs h-0 overflow-hidden invisible">
          <span className="w-[86px] flex-shrink-0" />
          {showPid && <span className="w-[44px] flex-shrink-0" />}
          <span className="w-3 flex-shrink-0" />
          <span className="w-[160px] flex-shrink-0" />
          <span ref={rulerRef} className="flex-1 min-w-0 overflow-hidden">
            <span className="inline-block whitespace-pre">{RULER_TEXT}</span>
          </span>
        </div>
        {total === 0 ? (
          empty
        ) : (
          <div style={{ height: offsets[total], position: 'relative' }}>
            <div style={{ transform: `translateY(${offsets[start]}px)` }}>
              {visible.map((row) => (
                <LogRowView
                  key={row.seq}
                  row={row}
                  selected={row.seq === selectedSeq}
                  showPid={showPid}
                  columns={columns}
                  onSelect={onSelect}
                />
              ))}
            </div>
          </div>
        )}
      </div>

      {!following && !suppressJumpPill && total > 0 && (
        <button
          onClick={jumpToLatest}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1.5 h-8 px-3 rounded-full bg-accent text-white text-sm font-medium shadow-lg shadow-black/40 hover:bg-accent-hover transition-colors animate-pop-in"
        >
          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 14l-7 7m0 0l-7-7m7 7V3" />
          </svg>
          {newCount > 0 ? `Jump to latest (${newCount.toLocaleString()} new)` : 'Jump to latest'}
        </button>
      )}
    </div>
  );
}

function indexOfSeq(rows: readonly LogRow[], seq: number): number {
  const index = firstIndexAfter(rows, seq - 1);
  return index < rows.length && rows[index].seq === seq ? index : -1;
}

interface LogRowViewProps {
  row: LogRow;
  selected: boolean;
  showPid: boolean;
  columns: number;
  onSelect: (row: LogRow | null) => void;
}

const LogRowView = memo(function LogRowView({ row, selected, showPid, columns, onSelect }: LogRowViewProps) {
  const total = wrappedRows(row, columns);
  const messageClass = `flex-1 min-w-0 ${MESSAGE_CLASS[row.level] ?? 'text-text-primary'}`;
  let message: React.ReactNode;
  if (total === 1) {
    message = <span className={`${messageClass} ${LINE_CLASS}`}>{row.message.replaceAll('\t', '    ')}</span>;
  } else {
    const lines = wrapMessage(row.message, columns);
    const shown = total > MAX_ENTRY_ROWS ? lines.slice(0, MAX_ENTRY_ROWS - 1) : lines;
    message = (
      <div className={messageClass}>
        {shown.map((text, index) => (
          <div key={index} className={LINE_CLASS}>
            {text}
          </div>
        ))}
        {total > MAX_ENTRY_ROWS && (
          <div className="text-text-muted truncate font-sans">
            {(total - shown.length).toLocaleString()} more lines. Click to see the whole message.
          </div>
        )}
      </div>
    );
  }
  return (
    <div
      onClick={() => onSelect(selected ? null : row)}
      data-log-row
      className={`flex items-start gap-3 px-3 font-mono text-xs cursor-default overflow-hidden ${
        selected ? 'bg-accent-muted' : 'hover:bg-surface-hover'
      }`}
      style={{ height: rowHeight(row, columns), lineHeight: `${LOG_ROW_HEIGHT}px` }}
    >
      <span className="w-[86px] flex-shrink-0 text-text-muted whitespace-nowrap">{shortTime(row.timestamp)}</span>
      {showPid && <span className="w-[44px] flex-shrink-0 text-right text-text-muted">{row.pid ?? ''}</span>}
      <span className={`w-3 flex-shrink-0 text-center font-semibold log-${row.level}`}>{row.level}</span>
      <span className="w-[160px] flex-shrink-0 truncate text-text-secondary" title={row.tag}>
        {row.tag}
      </span>
      {message}
    </div>
  );
});

/** One display row of a message: already wrapped to fit, indentation kept. */
const LINE_CLASS = 'block overflow-hidden whitespace-pre';
