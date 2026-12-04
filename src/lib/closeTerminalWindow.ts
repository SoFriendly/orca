import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

export function onTerminalWindowClose(getTerminalIds: () => string[]) {
  const window = getCurrentWindow();
  return window.onCloseRequested(async (event) => {
    // Tauri destroys the window after this callback unless JS also vetoes it.
    if (window.label === "main" && await invoke<boolean>("keep_portal_window")) {
      event.preventDefault();
      return;
    }

    const ids = getTerminalIds();
    if (ids.length) await invoke("kill_terminals", { ids });
  });
}
