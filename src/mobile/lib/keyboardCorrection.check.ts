import assert from "node:assert/strict";
import { keyboardCorrection } from "./keyboardCorrection.ts";

assert.equal(keyboardCorrection("say teh", "say the"), "\x7f\x7fhe");
assert.equal(keyboardCorrection("I dont", "I don't"), "\x7f't");
assert.equal(keyboardCorrection("word", "word"), "");
assert.equal(keyboardCorrection("🌵", "🌴"), "\x7f🌴");
