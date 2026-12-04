import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useSettingsStore } from "@/stores/settingsStore";
import App from "./App";
import { useLiquidGlassWindow } from "@/lib/windowGlass";
import { setupPortalEventListeners, setupGitChangeForwarding } from "@/stores/portalStore";

export function startDesktopApp(root: HTMLElement) {
  window.addEventListener("storage", (event) => {
    if (event.storageArea === localStorage && event.key === useSettingsStore.persist.getOptions().name) {
      void useSettingsStore.persist.rehydrate();
    }
  });

  // Initialize portal event listeners (connection state, commands from phones)
  setupPortalEventListeners();

  // Initialize git file change forwarding to phones
  setupGitChangeForwarding();

  // Every window runs this entry, so new windows get the glass too.
  useLiquidGlassWindow();

  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </React.StrictMode>,
  );

  // Show window after content is ready
  const showWindow = async () => {
    try {
      const window = getCurrentWindow();
      await window.show();
      await window.setFocus();
    } catch (e) {
      console.error("Failed to show window:", e);
    }
  };

  // Small delay to ensure content is painted
  setTimeout(showWindow, 100);
}
