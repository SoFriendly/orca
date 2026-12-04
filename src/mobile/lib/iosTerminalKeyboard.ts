import { keyboardCorrection } from "./keyboardCorrection";

export function isNativeTextKey(event: KeyboardEvent) {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  return event.isComposing || event.keyCode === 229 || Array.from(event.key).length === 1 ||
    event.key === "Backspace" || event.key === "Dead";
}

// xterm normally cancels printable keydowns before WebKit can edit the
// textarea. Keep the keyboard's word context and forward its committed edits.
export function bindIOSKeyboard(input: HTMLTextAreaElement, send: (data: string) => void) {
  const host = input.parentElement!;
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  let committed = "";
  let composing = false;

  const reset = () => {
    input.value = "";
    committed = "";
    composing = false;
  };
  const commit = () => {
    // WebKit may use a nonbreaking space for a trailing keyboard space.
    const value = input.value.replace(/\u00a0/g, " ");
    const data = keyboardCorrection(committed, value);
    committed = value;
    if (data) send(data);
  };
  host.addEventListener("beforeinput", (event) => {
    if (event.target !== input || composing) return;
    if (event.inputType === "deleteContentBackward" && !input.value) {
      // The PTY may already contain text from another client or shell history.
      event.preventDefault();
      send("\x7f");
    } else if (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph") {
      event.preventDefault();
      reset();
      send("\r");
    }
  }, options);
  host.addEventListener("input", (event) => {
    if (event.target !== input) return;
    event.stopPropagation();
    if (!composing) commit();
  }, options);
  for (const type of ["compositionstart", "compositionupdate", "compositionend"] as const) {
    host.addEventListener(type, (event) => {
      if (event.target !== input) return;
      event.stopPropagation();
      composing = type !== "compositionend";
      if (!composing) commit();
    }, options);
  }
  input.addEventListener("blur", reset, { signal: controller.signal });
  return { reset, dispose: () => controller.abort() };
}
