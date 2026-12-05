/**
 * Infer the column width a cursor-addressed PTY replay buffer was rendered at.
 *
 * Normal-buffer TUIs like Claude Code (Ink) and Codex emit relative cursor-up
 * (`CSI n A`) and column-offset (`CSI n C` / `CSI n G`) redraws calculated for
 * the terminal width that was active when those bytes were written. Replaying
 * a 120-col desktop buffer directly into a 44-col phone xterm causes every
 * cursor-up to land on the wrong wrapped row and shred the text.
 *
 * When the desktop does not report its cols (or when the buffer predates a
 * resize), we inspect the tail of the raw replay bytes to recover the exact
 * column width so xterm can parse the replay cleanly before reflowing to phone
 * width.
 */

const TAIL_BYTES = 128 * 1024;
const MIN_COLS = 40;
const MAX_COLS = 320;

const CSI_RE = /\x1b\[([0-?]*[ -/]*[@-~])/g;
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const STR_RE = /\x1b[_PX^][\s\S]*?(?:\x1b\\|$)/g;
const RULE_RE = /([╭┌├╰└]?)\s*([─━═]{40,320})([╮┐┤╯┘]?)/g;

function decodeTail(chunks: Uint8Array[]): string {
  if (chunks.length === 0) return "";
  let total = 0;
  let startIdx = chunks.length - 1;
  while (startIdx > 0 && total + chunks[startIdx].length < TAIL_BYTES) {
    total += chunks[startIdx].length;
    startIdx--;
  }
  const slice = chunks.slice(startIdx);
  const len = slice.reduce((sum, c) => sum + c.length, 0);
  const combined = new Uint8Array(len);
  let offset = 0;
  for (const c of slice) {
    combined.set(c, offset);
    offset += c.length;
  }
  const view = combined.length > TAIL_BYTES ? combined.subarray(combined.length - TAIL_BYTES) : combined;
  return new TextDecoder("utf-8", { fatal: false }).decode(view);
}

export function inferReplayCols(chunks: Uint8Array[]): number | null {
  const raw = decodeTail(chunks);
  if (!raw) return null;

  let hasCursorAddressing = false;
  let maxExplicitCol = 0;

  // Scan CSI sequences for cursor-up / cursor-position / column moves.
  CSI_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CSI_RE.exec(raw)) !== null) {
    const seq = match[1];
    const final = seq[seq.length - 1];
    const params = seq.slice(0, -1);
    if (final === "A" || final === "F" || final === "K") {
      hasCursorAddressing = true;
    } else if (final === "H" || final === "f") {
      hasCursorAddressing = true;
      const parts = params.split(";");
      const col = parts.length >= 2 ? parseInt(parts[1], 10) : 1;
      if (Number.isFinite(col) && col >= MIN_COLS && col <= MAX_COLS) {
        if (col > maxExplicitCol) maxExplicitCol = col;
      }
    } else if (final === "G" || final === "`") {
      hasCursorAddressing = true;
      const col = parseInt(params, 10);
      if (Number.isFinite(col) && col >= MIN_COLS && col <= MAX_COLS) {
        if (col > maxExplicitCol) maxExplicitCol = col;
      }
    }
  }

  if (!hasCursorAddressing) return null;

  // Strip escape sequences so a horizontal rule split by SGR color codes is seen intact.
  const plain = raw.replace(OSC_RE, "").replace(STR_RE, "").replace(CSI_RE, "");

  // Find the most recent full-width divider rule (Claude Code draws two `─` rules
  // across the exact terminal width on every render; framed boxes add 2 corner cols).
  let lastRuleCols = 0;
  RULE_RE.lastIndex = 0;
  while ((match = RULE_RE.exec(plain)) !== null) {
    const leftCorner = match[1];
    const runLen = match[2].length;
    const rightCorner = match[3];
    const width = runLen + (leftCorner ? 1 : 0) + (rightCorner ? 1 : 0);
    if (width >= MIN_COLS && width <= MAX_COLS) {
      lastRuleCols = width;
    }
  }

  const candidate = lastRuleCols >= MIN_COLS ? lastRuleCols : maxExplicitCol;
  return candidate >= MIN_COLS ? candidate : null;
}
