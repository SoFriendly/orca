// Run with: node --experimental-strip-types src/mobile/lib/replayWidth.check.ts
import assert from "node:assert/strict";
import { inferReplayCols } from "./replayWidth.ts";

const enc = (s: string) => new TextEncoder().encode(s);

// Plain shell output without cursor addressing should not force a wider replay width.
assert.equal(inferReplayCols([enc("ls -la\r\ntotal 42\r\n" + "─".repeat(100) + "\r\n")]), null);

// Claude Code full-width divider rule with SGR color codes & cursor-up redraws.
const claude114 =
  "\x1b[2A\x1b[2K\x1b[38;5;240m" +
  "─".repeat(114) +
  "\x1b[0m\r\n> Try something\r\n\x1b[38;5;240m" +
  "─".repeat(114) +
  "\x1b[0m\r\n";
assert.equal(inferReplayCols([enc(claude114)]), 114);

// Framed box (`╭───╮`) adds 2 corner columns.
const framed96 = "\x1b[1;1H╭" + "─".repeat(94) + "╮\r\n│ hello │\r\n╰" + "─".repeat(94) + "╯\r\n";
assert.equal(inferReplayCols([enc(framed96)]), 96);

// Uses the most recent rule width after a desktop window resize.
const resized =
  "\x1b[3A" + "─".repeat(140) + "\r\n" + "\x1b[2A" + "─".repeat(88) + "\r\n";
assert.equal(inferReplayCols([enc(resized)]), 88);

// Explicit cursor column moves (`CSI row;col H` / `CSI col G`) without rules.
const codex102 = "\x1b[12;102H*\x1b[2A\x1b[80Gok";
assert.equal(inferReplayCols([enc(codex102)]), 102);

// Empty buffer returns null.
assert.equal(inferReplayCols([]), null);

console.log("replayWidth ok");
