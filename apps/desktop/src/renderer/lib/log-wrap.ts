/**
 * Hard-wraps log messages to a column count, the way a terminal does. The
 * list is windowed, so it must know every entry's height without rendering
 * it; wrapping here instead of in CSS makes that height exact. Free of React
 * and runtime imports so it can be unit-tested from src/main.
 */

/** Anything that may be wider than one monospace column (CJK, emoji, surrogates). */
const WIDE_RE = /[ᄀ-￿]/;
const TAB = '    ';

function columns(code: number): number {
  if (code < 0x1100) return 1;
  return code <= 0x115f ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
    ? 2
    : 1;
}

function wrapWideLine(line: string, cols: number, out: string[]): void {
  let start = 0;
  let width = 0;
  for (let i = 0; i < line.length; ) {
    const code = line.charCodeAt(i);
    const pair = code >= 0xd800 && code <= 0xdbff && i + 1 < line.length;
    const w = pair ? 2 : columns(code);
    if (width + w > cols && i > start) {
      out.push(line.slice(start, i));
      start = i;
      width = 0;
    }
    width += w;
    i += pair ? 2 : 1;
  }
  out.push(line.slice(start));
}

const expandTabs = (line: string) => (line.includes('\t') ? line.replaceAll('\t', TAB) : line);

/** The message as display rows of at most `cols` columns each. */
export function wrapMessage(message: string, cols: number): string[] {
  const width = Math.max(1, Math.floor(cols));
  const out: string[] = [];
  for (const raw of message.split('\n')) {
    const line = expandTabs(raw);
    if (WIDE_RE.test(line)) {
      wrapWideLine(line, width, out);
    } else if (line.length <= width) {
      out.push(line);
    } else {
      for (let i = 0; i < line.length; i += width) out.push(line.slice(i, i + width));
    }
  }
  return out;
}

/** `wrapMessage(message, cols).length`, without building the rows when it can. */
export function countWrappedRows(message: string, cols: number): number {
  const width = Math.max(1, Math.floor(cols));
  if (message.length <= width && !message.includes('\n') && !message.includes('\t') && !WIDE_RE.test(message)) return 1;
  let count = 0;
  for (const raw of message.split('\n')) {
    const line = expandTabs(raw);
    if (WIDE_RE.test(line)) {
      const rows: string[] = [];
      wrapWideLine(line, width, rows);
      count += rows.length;
    } else {
      count += Math.max(1, Math.ceil(line.length / width));
    }
  }
  return count;
}
