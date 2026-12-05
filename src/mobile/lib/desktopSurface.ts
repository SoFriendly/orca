import { create } from "zustand";
import { takeCommand, useUiStore } from "../stores/uiStore";
import { remote } from "./remote";
import { useConnectionStore } from "../stores/connectionStore";

export type MacWindow = {
  id: number;
  title: string;
  icon?: string | null;
  application_name?: string;
  application_id?: string;
};
export function surface<T>(
  action: string,
  params: Record<string, unknown> = {},
) {
  return remote.invoke<T>("desktop_surface", {
    request: { action, ...params },
  });
}

export function macKey(window: number, key: string) {
  return surface("key", { window, key, modifiers: takeCommand() ? ["command"] : [] });
}

export type MacApp = { name: string; application_id: string; icon?: string };

/** A newly launched app can take a moment to create its first window. */
export async function launchMacApp(id: string, isCurrent: () => boolean) {
  await surface("launch", { id });
  for (let attempt = 0; attempt < 8 && isCurrent(); attempt++) {
    const windows = await surface<MacWindow[]>("windows");
    if (!isCurrent()) return;
    const owned = windows.filter((window) => window.application_id === id);
    if (owned.length) return owned;
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  return [];
}

export type Viewer = {
  key: string;
  title: string;
  window?: MacWindow;
  error?: string;
  portal: string | null;
  project: string | null;
};
export const useMacViewer = create<{ tabs: Viewer[]; selected: string | null }>(
  () => ({ tabs: [], selected: null }),
);
function openTab(tab: Viewer) {
  useMacViewer.setState((s) => ({
    tabs: s.tabs.some((t) => t.key === tab.key)
      ? s.tabs.map((t) => (t.key === tab.key ? tab : t))
      : [...s.tabs, tab],
    selected: tab.key,
  }));
  const ui = useUiStore.getState();
  ui.closeSheet();
  ui.setTab("assistant", tab.project);
}
function scope() {
  const s = useConnectionStore.getState();
  return { portal: s.activePortalId, project: s.activeProject?.id ?? null };
}
export function showMacWindow(window: MacWindow) {
  const ctx = scope();
  openTab({
    key: JSON.stringify([ctx.portal, ctx.project, "window", window.id]),
    title: window.title || window.application_name || "Mac window",
    window,
    ...ctx,
  });
}
export function closeMacWindow(key: string) {
  useMacViewer.setState((s) => {
    const closing = s.tabs.find((t) => t.key === key);
    const tabs = s.tabs.filter((t) => t.key !== key);
    return {
      tabs,
      selected:
        s.selected === key
          ? (tabs
              .filter(
                (t) =>
                  t.portal === closing?.portal && t.project === closing.project,
              )
              .pop()?.key ?? null)
          : s.selected,
    };
  });
}
export async function previewOnMac(path: string) {
  const ctx = scope(),
    key = JSON.stringify([ctx.portal, ctx.project, "file", path]);
  const existing = useMacViewer.getState().tabs.find((t) => t.key === key);
  if (existing && !existing.error) {
    openTab(existing);
    return;
  }
  openTab({ key, title: path.split("/").pop() || path, ...ctx });
  try {
    const window = await surface<MacWindow>("preview", { path });
    useMacViewer.setState((s) => ({
      tabs: s.tabs.map((t) => (t.key === key ? { ...t, window } : t)),
    }));
  } catch (e) {
    useMacViewer.setState((s) => ({
      tabs: s.tabs.map((t) => (t.key === key ? { ...t, error: String(e) } : t)),
    }));
  }
}
