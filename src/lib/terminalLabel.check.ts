// Run with node src/lib/terminalLabel.check.ts
import assert from "node:assert/strict";
import xterm from "@xterm/xterm";
import { resolveTerminalLink } from "./terminalLabel.ts";

const term = new xterm.Terminal({ allowProposedApi: true, cols: 38, rows: 6 });
const write = (text: string) => new Promise<void>(done => term.write(text, done));
const paths = ["/screenshots/preview.png"];
const lookup = async (label: string) => label === "View screenshot" ? paths : [];

// The actual cursor movements Codex uses to paint the label on a narrow screen.
await write("  In the simulator only.\x1b[1;34H\x1b[4mView\x1b[2;3Hscreenshot\x1b[24m");
for (const [col, row] of [[33, 0], [4, 1]]) {
  assert.deepEqual(await resolveTerminalLink(term, col, row, lookup), paths);
}
assert.equal(resolveTerminalLink(term, 1, 1, lookup), undefined);

// xterm itself can also wrap a label, including in the middle of a word.
term.reset();
await write(" ".repeat(31) + "\x1b[4mView screenshot\x1b[24m");
assert.deepEqual(await resolveTerminalLink(term, 2, 1, lookup), paths);

// Adjacent standalone underlines must still resolve to their individual files.
term.reset();
await write("\x1b[4mOther link\x1b[24m\r\n\x1b[4mView screenshot\x1b[24m");
assert.deepEqual(await resolveTerminalLink(term, 3, 1, lookup), paths);
term.dispose();
