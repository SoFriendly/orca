// Self-check: node --experimental-strip-types src/lib/toggleCommitFiles.check.ts
import assert from "node:assert/strict";
import { toggleCommitFiles } from "./toggleCommitFiles.ts";

const included = new Set(["a", "c"]);
assert.deepEqual(toggleCommitFiles(included, ["a", "b"]), new Set(["a", "b", "c"]));
assert.deepEqual(toggleCommitFiles(included, ["a", "c"]), new Set());
assert.deepEqual(toggleCommitFiles(included, ["a"]), new Set(["c"]));
assert.deepEqual(included, new Set(["a", "c"]));
