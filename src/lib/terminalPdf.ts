import type { Terminal } from "@xterm/xterm";

// Codex's text-only file tab prints the filename and its parent on separate rows.
export function pdfFromFileError(rows: string[]): string | null {
  const header = rows.findIndex(row => row.trim() === "Could not open file");
  if (header < 0) return null;
  const lines = rows.slice(header + 1).map(row => row.trim());
  const parent = lines.findIndex(row => /^in (?:\/|[A-Za-z]:[\\/])/.test(row));
  if (parent < 1) return null;
  const name = lines.slice(0, parent).join("");
  if (!/^[^/\\]+\.pdf$/i.test(name)) return null;
  const end = lines.indexOf("", parent + 1);
  if (end < 0 || !lines.slice(end + 1).join(" ").trimStart().startsWith("Not a UTF-8 text file")) return null;
  const directory = lines.slice(parent, end).join("").slice(3);
  return directory + (/[\\/]$/.test(directory) ? "" : directory.includes("\\") ? "\\" : "/") + name;
}

export function watchTerminalPdf(term: Terminal, change: (path: string | null) => void) {
  let last: string | null = null;
  return term.onRender(() => {
    const buf = term.buffer.active;
    const row = (i: number) => buf.getLine(buf.viewportY + i)?.translateToString(true) ?? "";
    // Only scan the viewport when the file error heading is actually visible.
    let path: string | null = null;
    for (let i = 0; i < Math.min(5, term.rows); i++) {
      if (row(i).trim() === "Could not open file") {
        path = pdfFromFileError(Array.from({ length: term.rows - i }, (_, j) => row(i + j)));
        break;
      }
    }
    if (path !== last) {
      last = path;
      change(path);
    }
  });
}
