// xterm handles composition and ordinary typing. A keyboard can also replace
// text it already sent to the PTY, e.g. when accepting a spelling suggestion.
export function keyboardCorrection(before: string, after: string) {
  const original = Array.from(before);
  const corrected = Array.from(after);
  let common = 0;
  while (common < original.length && original[common] === corrected[common]) common++;
  return "\x7f".repeat(original.length - common) + corrected.slice(common).join("");
}
