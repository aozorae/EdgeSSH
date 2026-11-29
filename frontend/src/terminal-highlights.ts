import type { IBufferCell, IBufferLine, IMarker, Terminal } from '@xterm/xterm';
import { matchTerminalHighlights, type HighlightKind, type HighlightMatch } from './terminal-highlight-rules';

const STORAGE_KEY = 'workers-webssh.terminal-highlight';
const WRAP_CONTEXT_ROWS = 2;
const MAX_SPANS_PER_ROW = 24;

const PALETTES = {
  dark: {
    error: '#ff7b82', warning: '#f5c76b', success: '#69e6b4', info: '#67d8e7',
    timestamp: '#879ba7', address: '#70b7ff', path: '#c69cff',
  },
  light: {
    error: '#c63d4b', warning: '#895900', success: '#087554', info: '#0f7285',
    timestamp: '#536771', address: '#246da8', path: '#7b3fa8',
  },
} satisfies Record<string, Record<HighlightKind, string>>;

interface HighlightSpan {
  x: number;
  width: number;
  kind: HighlightKind;
}

interface HighlightedRow {
  marker: IMarker;
  signature: string;
}

function viewportMarker(terminal: Terminal, row: number, cursor: number): IMarker {
  const marker = terminal.registerMarker(row - cursor);
  // xterm 6 用 marker.line 索引装饰，释放原标记会先把行号设为 -1。
  // 装饰固定在这一绝对行，可随原标记释放；缓冲区变动后由下一帧重新定位。
  return {
    id: marker.id,
    line: row,
    get isDisposed() { return marker.isDisposed; },
    onDispose: marker.onDispose,
    dispose: () => marker.dispose(),
  };
}

function spansForRow(line: IBufferLine, cell: IBufferCell, matches: HighlightMatch[], matchIndex: number, start: number, end: number): HighlightSpan[] {
  const spans: HighlightSpan[] = [];
  let offset = start;
  let previous: HighlightSpan | undefined;

  // 正则索引按 UTF-16 计数，装饰按终端列定位。逐个读取单元格，避免中文、组合字符和 emoji 把颜色推到邻列。
  for (let x = 0; x < line.length && offset < end && matchIndex < matches.length; ) {
    line.getCell(x, cell);
    const width = cell.getWidth() || 1;
    const next = offset + (cell.getChars().length || 1);
    while (matchIndex < matches.length && matches[matchIndex].end <= offset) matchIndex++;
    const match = matches[matchIndex];
    if (match && match.start <= offset && next <= match.end && cell.isAttributeDefault()) {
      if (previous?.kind === match.kind && previous.x + previous.width === x) {
        previous.width += width;
      } else {
        if (spans.length >= MAX_SPANS_PER_ROW) break;
        previous = { x, width, kind: match.kind };
        spans.push(previous);
      }
    }
    offset = next;
    x += width;
  }
  return spans;
}

export function attachTerminalHighlights(terminal: Terminal, button: HTMLButtonElement) {
  let enabled = true;
  try { enabled = localStorage.getItem(STORAGE_KEY) !== 'off'; } catch { /* 禁用存储时仍可在本页切换。 */ }

  let scheme: keyof typeof PALETTES = 'dark';
  let frame: number | undefined;
  let rendered: HighlightedRow[] = [];

  function clear(): void {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
    for (const { marker } of rendered) marker.dispose();
    rendered = [];
  }

  function refresh(): void {
    frame = undefined;
    const buffer = terminal.buffer.active;
    if (!enabled || buffer.type !== 'normal') return;

    // 复用仍在视口内且颜色未变的装饰，避免触发多余的 xterm 重绘。
    const previous = new Map(rendered.filter(({ marker }) => !marker.isDisposed).map((entry) => [entry.marker.line, entry]));
    rendered = [];
    const cell = buffer.getNullCell();
    const first = buffer.viewportY;
    const end = Math.min(first + terminal.rows, buffer.length);
    const cursor = buffer.baseY + buffer.cursorY;
    let row = first;
    while (row > Math.max(0, first - WRAP_CONTEXT_ROWS) && buffer.getLine(row)?.isWrapped) row--;

    while (row < end) {
      const lines: { row: number; line: IBufferLine; start: number; end: number }[] = [];
      let text = '';
      do {
        const line = buffer.getLine(row)!;
        const next = buffer.getLine(row + 1);
        const wrapped = next?.isWrapped === true;
        const start = text.length;
        // 双宽字符移到下一行时，xterm 会在当前行宽的最后一列留下空单元格。
        const wideWrap = wrapped && next.getCell(0, cell)?.getWidth() === 2
          && !line.getCell(line.length - 1, cell)?.getChars() && cell.getWidth() === 1;
        text += line.translateToString(!wrapped, 0, wideWrap ? line.length - 1 : line.length);
        if (row >= first && row < end) lines.push({ row, line, start, end: text.length });
        row++;
        if (!wrapped) break;
      } while (row < end + WRAP_CONTEXT_ROWS);

      if (!text) continue;
      const matches = matchTerminalHighlights(text);
      let matchIndex = 0;
      for (const line of lines) {
        while (matchIndex < matches.length && matches[matchIndex].end <= line.start) matchIndex++;
        if (matchIndex === matches.length) break;
        if (matches[matchIndex].start >= line.end) continue;
        const spans = spansForRow(line.line, cell, matches, matchIndex, line.start, line.end);
        if (!spans.length) continue;

        const signature = spans.map(({ x, width, kind }) => `${x}:${width}:${kind}`).join(',');
        const entry = previous.get(line.row);
        if (entry?.signature === signature) {
          rendered.push(entry);
          previous.delete(line.row);
          continue;
        }
        const marker = viewportMarker(terminal, line.row, cursor);
        for (const { x, width, kind } of spans) {
          terminal.registerDecoration({ marker, x, width, foregroundColor: PALETTES[scheme][kind] });
        }
        rendered.push({ marker, signature });
      }
    }
    for (const { marker } of previous.values()) marker.dispose();
  }

  function schedule(): void {
    // 数据包和滚动事件可以密集到达，每帧只扫描可见区及两侧的换行上下文。
    if (enabled && frame === undefined && terminal.buffer.active.type === 'normal') {
      frame = window.requestAnimationFrame(refresh);
    }
  }

  function updateButton(): void {
    button.setAttribute('aria-pressed', String(enabled));
  }

  updateButton();
  button.addEventListener('click', () => {
    enabled = !enabled;
    updateButton();
    try { localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off'); } catch { /* 本页状态已经更新。 */ }
    if (enabled) schedule();
    else clear();
  });
  terminal.onWriteParsed(schedule);
  terminal.onScroll(schedule);
  terminal.onResize(() => { clear(); schedule(); });
  terminal.buffer.onBufferChange(() => { clear(); schedule(); });

  return (nextScheme: keyof typeof PALETTES) => {
    if (nextScheme !== scheme) {
      scheme = nextScheme;
      clear();
      schedule();
    }
  };
}
