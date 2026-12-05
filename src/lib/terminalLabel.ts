import type { IBufferLine, Terminal as XTerm } from "@xterm/xterm";

function underlineAt(line: IBufferLine | undefined, col: number) {
  if (!line?.getCell(col)?.isUnderline()) return;
  let start = col, end = col + 1;
  while (start > 0 && line.getCell(start - 1)?.isUnderline()) start--;
  while (end < line.length && line.getCell(end)?.isUnderline()) end++;
  return { start, end, text: line.translateToString(false, start, end) };
}

function edgeRun(line: IBufferLine | undefined, fromStart: boolean) {
  if (!line) return;
  let col = fromStart ? 0 : line.length - 1;
  while (col >= 0 && col < line.length) {
    if (line.getCell(col)?.getChars().trim()) return underlineAt(line, col);
    col += fromStart ? 1 : -1;
  }
}

// Codex positions wrapped words explicitly, so continuation rows can have
// isWrapped=false and start with an unstyled gutter. Only cross a row boundary
// when the visible text on both sides ends/starts in an underline.
export function resolveTerminalLink(
  term: XTerm, col: number, row: number, lookup: (label: string) => Promise<string[]>,
): Promise<string[]> | undefined {
  const buffer = term.buffer.active;
  const line = buffer.getLine(row);
  const hit = underlineAt(line, col);
  if (!line || !hit?.text.trim()) return;

  let label = hit.text;
  let current = line, run = hit;
  for (let y = row - 1; y >= 0 && !current.translateToString(true, 0, run.start).trim(); y--) {
    const prev = buffer.getLine(y);
    const previousRun = edgeRun(prev, false);
    if (!prev || !previousRun) break;
    label = previousRun.text + (current.isWrapped ? "" : " ") + label;
    current = prev;
    run = previousRun;
  }

  current = line;
  run = hit;
  for (let y = row + 1; y < buffer.length && !current.translateToString(true, run.end).trim(); y++) {
    const next = buffer.getLine(y);
    const nextRun = edgeRun(next, true);
    if (!next || !nextRun) break;
    label += (next.isWrapped ? "" : " ") + nextRun.text;
    current = next;
    run = nextRun;
  }

  const joined = label.trim(), fragment = hit.text.trim();
  if (joined === fragment) return lookup(joined);
  return lookup(joined).then(paths => paths.length ? paths : lookup(fragment));
}
