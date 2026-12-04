import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { emit, TauriEvent } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { onTerminalWindowClose } from "./closeTerminalWindow.ts";

Object.defineProperty(globalThis, "window", { value: { crypto: globalThis.crypto } });

async function closeWindow(label: string, portalEnabled: boolean) {
  const actions: string[] = [];
  mockWindows(label);
  mockIPC((command, args) => {
    if (command === "keep_portal_window") return portalEnabled;
    if (command === "kill_terminals") assert.deepEqual(args, { ids: ["shell"] });
    actions.push(command);
  }, { shouldMockEvents: true });
  const unlisten = await onTerminalWindowClose(() => ["shell"]);
  await emit(TauriEvent.WINDOW_CLOSE_REQUESTED);
  await setImmediate();
  unlisten();
  clearMocks();
  return actions;
}

assert.deepEqual(await closeWindow("main", true), []);
const ordinaryClose = ["kill_terminals", "plugin:window|destroy"];
assert.deepEqual(await closeWindow("main", false), ordinaryClose);
assert.deepEqual(await closeWindow("project-2", true), ordinaryClose);
