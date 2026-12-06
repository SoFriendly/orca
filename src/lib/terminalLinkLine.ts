import type { IBufferLine, Terminal } from "@xterm/xterm";
import { FILE_EXTENSIONS } from "./fileLinks.ts";

const pathAtEdge = /(?:^|[\s'"({\[,;:>`])((?:\/|~\/|\.\.?\/)[\w@./-]*)$/;

function indentedContinuation(previous: IBufferLine, next: IBufferLine, cols: number) {
  // Claude draws a fresh, indented row when a long inline path reaches its margin.
  const tail = previous.translateToString(true, Math.max(0, cols - 3)).trimEnd();
  return /[\w@./-]$/.test(tail) && /^ +[\w@./-]/.test(next.translateToString(true));
}

export function terminalLinkLine(term: Terminal, row: number) {
  const buffer = term.buffer.active;
  if (!buffer.getLine(row)) return;
  let first = row;
  let scanned = 0;
  while (first > 0) {
    const next = buffer.getLine(first)!;
    const previous = buffer.getLine(first - 1)!;
    if (!next.isWrapped && (scanned >= 2048 || !indentedContinuation(previous, next, term.cols))) break;
    first--;
    scanned += term.cols;
  }

  const rows: { y: number; indent: number; offset: number; line: IBufferLine }[] = [];
  let full = "";
  for (let y = first; y < buffer.length; y++) {
    const line = buffer.getLine(y)!;
    let text = line.translateToString(true);
    let indent = 0;
    if (y > first && !line.isWrapped) {
      const path = pathAtEdge.exec(full.trimEnd())?.[1];
      const ext = path?.match(/\.([a-z\d]+)$/i)?.[1].toLowerCase();
      if (path && !(ext && FILE_EXTENSIONS.has(ext)) && indentedContinuation(rows[rows.length - 1].line, line, term.cols)) {
        full = full.trimEnd();
        indent = text.length - text.trimStart().length;
        text = text.slice(indent);
      } else {
        if (y > row) break;
        rows.length = 0;
        full = "";
      }
    }
    rows.push({ y, indent, offset: full.length, line });
    full += text;
  }
  function position(index: number, end: boolean) {
    let i = rows.length - 1;
    while (i > 0 && rows[i].offset > index) i--;
    const r = rows[i];
    let offset = r.offset;
    for (let col = r.indent; col < r.line.length; col++) {
      const cell = r.line.getCell(col)!;
      if (!cell.getWidth()) continue;
      offset += cell.getChars().length || 1;
      if (index < offset) return { x: col + (end ? cell.getWidth() : 1), y: r.y + 1 };
    }
    return { x: r.line.length, y: r.y + 1 };
  }
  return {
    full,
    first: rows[0].y,
    offsetAt(col: number) {
      const r = rows[row - rows[0].y];
      return col < r.indent ? -1 : r.offset + r.line.translateToString(false, r.indent, col).length;
    },
    range(start: number, end: number) {
      return { start: position(start, false), end: position(end - 1, true) };
    },
  };
}
