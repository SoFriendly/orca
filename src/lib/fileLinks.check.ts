// Self-check: npx tsx src/lib/fileLinks.check.ts
import assert from "node:assert/strict";
import { pdfFromFileError } from "./terminalPdf.ts";
import { findFileLinksInLine, parseFileUri, resolveFilePath, isImageFilePath } from "./fileLinks.ts";
import { diacriticToIndex, parsePlaceholderChars, parseKittyParams } from "./kittyUnicodeAddon.ts";

// parseFileUri
assert.deepEqual(
  parseFileUri("file:///Volumes/EXT/GitHub/orca/src/App.tsx#L12-L34"),
  { path: "/Volumes/EXT/GitHub/orca/src/App.tsx", line: 12, endLine: 34, column: undefined },
);
assert.deepEqual(
  parseFileUri("file:///Users/atlas/my%20file.ts:42:7"),
  { path: "/Users/atlas/my file.ts", line: 42, endLine: undefined, column: 7 },
);
assert.equal(parseFileUri("https://example.com/a.ts"), null);

// findFileLinksInLine: absolute, home, relative, line:col, #L, images
const line = "See /Volumes/EXT/GitHub/orca/src/App.tsx:10:4 and ~/shots/demo.png and src/mobile/mobile.css#L325-L340";
const links = findFileLinksInLine(line);
assert.equal(links.length, 3);
assert.equal(links[0].path, "/Volumes/EXT/GitHub/orca/src/App.tsx");
assert.equal(links[0].line, 10);
assert.equal(links[0].column, 4);
assert.equal(links[1].path, "~/shots/demo.png");
assert.equal(isImageFilePath(links[1].path), true);
assert.equal(links[2].path, "src/mobile/mobile.css");
assert.equal(links[2].line, 325);
assert.equal(links[2].endLine, 340);

// URLs should not be false-matched as file paths
const urlLinks = findFileLinksInLine("Visit https://example.com/path/index.html today");
assert.equal(urlLinks.length, 0);

// resolveFilePath
assert.equal(resolveFilePath("src/App.tsx", "/repo"), "/repo/src/App.tsx");
assert.equal(resolveFilePath("./src/App.tsx", "/repo/"), "/repo/src/App.tsx");
assert.equal(resolveFilePath("/abs/a.ts", "/repo"), "/abs/a.ts");
assert.equal(resolveFilePath("~/a.ts", "/repo"), "~/a.ts");

// Kitty diacritics & placeholder parsing
assert.equal(diacriticToIndex(0x0305), 0);
assert.equal(diacriticToIndex(0x030d), 1);
assert.equal(diacriticToIndex(0x1d244), 296);

const cell = String.fromCodePoint(0x10eeee, 0x030d, 0x030e, 0x0305);
assert.deepEqual(parsePlaceholderChars(cell), { row: 1, col: 2, idMsb: 0 });
assert.equal(parsePlaceholderChars("abc"), null);

// Kitty params
assert.deepEqual(parseKittyParams("a=p,U=1,i=42,p=3,c=50,r=20,q=2"), {
  action: "p",
  unicodePlaceholder: 1,
  id: 42,
  placementId: 3,
  columns: 50,
  rows: 20,
  quiet: 2,
});


const errorRows = [
  " Could not open file", "", " lift-line-FIRST-SOUNDINGS-", " lowink-booklet-letter.pdf",
  " in /Volumes/EXT/GitHub/hypnotic-engine/", " games/lift-line/dist/issue/", "",
  " Not a UTF-8 text file: invalid utf-8", " sequence",
];
assert.equal(pdfFromFileError(errorRows),
  "/Volumes/EXT/GitHub/hypnotic-engine/games/lift-line/dist/issue/lift-line-FIRST-SOUNDINGS-lowink-booklet-letter.pdf");
assert.equal(pdfFromFileError(errorRows.slice(1)), null);
assert.equal(pdfFromFileError(errorRows.slice(0, -2)), null);

console.log("file links, terminal PDF paths, and Kitty Unicode checks passed");
