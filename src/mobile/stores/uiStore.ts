import { create } from "zustand";
import { persist } from "zustand/middleware";
import { belongsToProject, type TerminalSession } from "@/lib/terminalSessions";
import type { DesktopProject } from "./connectionStore";

export type TabId = "projects" | "git" | "assistant" | "terminal";
export type ProjectTabId = Exclude<TabId, "projects">;
export type DefaultProjectTab = "last" | ProjectTabId;

interface DialogButton {
  text: string;
  style?: "default" | "cancel" | "destructive";
  onPress?: () => void;
}

export interface DialogRequest {
  id: number;
  title: string;
  message?: string;
  buttons: DialogButton[];
}

/** A system menu the visible screen adds to the bar (the Git tab's actions). */
export interface ScreenMenu {
  label: string;
  sfSymbol: string;
  items: { id: string; title: string; sfSymbol?: string; subtitle?: string; destructive?: boolean }[];
  onSelect: (itemId: string) => void;
}

interface UiStore {
  keyboardOpen: boolean;
  cmd: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  toggleModifier: (key: "ctrl" | "alt" | "shift") => void;
  tab: TabId;
  /** What tab opens when picking a project from Projects: "last" remembers per-project & last used. */
  defaultProjectTab: DefaultProjectTab;
  lastProjectTab: ProjectTabId;
  perProjectTab: Record<string, ProjectTabId>;
  /** Persisted custom tab ordering, keyed by `${projectId}:assistant` or `${projectId}:shell`. */
  tabOrderByKey: Record<string, string[]>;
  showProjectSwitcher: boolean;
  screenMenu: ScreenMenu | null;
  setScreenMenu: (menu: ScreenMenu | null) => void;
  sheet: SheetId | null;
  dialogs: DialogRequest[];
  setTab: (tab: TabId, projectId?: string | null) => void;
  setDefaultProjectTab: (pref: DefaultProjectTab) => void;
  setTabOrder: (key: string, orderedIds: string[]) => void;
  setShowProjectSwitcher: (show: boolean) => void;
  forgetProjectTab: (projectId: string) => void;
  openSheet: (sheet: SheetId) => void;
  closeSheet: () => void;
  dismissDialog: (id: number) => void;
}

export type SheetId = "connect" | "settings" | "desktop";

export function takeCommand() {
  const { cmd } = useUiStore.getState();
  if (cmd) useUiStore.setState({ cmd: false });
  return cmd;
}

let nextDialog = 1;

export const useUiStore = create<UiStore>()(
  persist(
    (set) => ({
      keyboardOpen: false,
      cmd: false,
      ctrl: false,
      alt: false,
      shift: false,
      toggleModifier: (key) => set((state) => ({ [key]: !state[key] })),
      tab: "projects",
      defaultProjectTab: "last",
      lastProjectTab: "git",
      perProjectTab: {},
      tabOrderByKey: {},
      showProjectSwitcher: false,
      sheet: null,
      dialogs: [],
      screenMenu: null,
      setScreenMenu: (screenMenu) => set({ screenMenu }),
      setTab: (tab, projectId) =>
        set((state) => {
          if (tab === "projects") return { tab };
          return {
            tab,
            lastProjectTab: tab,
            ...(projectId ? { perProjectTab: { ...state.perProjectTab, [projectId]: tab } } : {}),
          };
        }),
      setDefaultProjectTab: (defaultProjectTab) => set({ defaultProjectTab }),
      setTabOrder: (key, orderedIds) =>
        set((state) => ({
          tabOrderByKey: { ...state.tabOrderByKey, [key]: orderedIds },
        })),
      setShowProjectSwitcher: (showProjectSwitcher) => set({ showProjectSwitcher }),
      forgetProjectTab: (projectId) =>
        set((state) => {
          if (!(projectId in state.perProjectTab)) return state;
          const { [projectId]: _drop, ...perProjectTab } = state.perProjectTab;
          return { perProjectTab };
        }),
      openSheet: (sheet) => set({ sheet }),
      closeSheet: () => set({ sheet: null }),
      dismissDialog: (id) => set((state) => ({ dialogs: state.dialogs.filter((d) => d.id !== id) })),
    }),
    {
      name: "orca-mobile-ui",
      partialize: (state) => ({
        tab: state.tab,
        defaultProjectTab: state.defaultProjectTab,
        lastProjectTab: state.lastProjectTab,
        perProjectTab: state.perProjectTab,
        tabOrderByKey: state.tabOrderByKey,
      }),
    }
  )
);

/** Sort live items according to a persisted custom order, keeping new items at the end. */
export function applyTabOrder<T extends { id: string }>(items: T[], order?: string[]): T[] {
  if (!order?.length || items.length < 2) return items;
  const rank = new Map(order.map((id, i) => [id, i]));
  return [...items].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra === undefined && rb === undefined) return 0;
    if (ra === undefined) return 1;
    if (rb === undefined) return -1;
    return ra - rb;
  });
}

/**
 * Pick the best tab when opening a project from Projects:
 * - Respect an explicit Default Tab preference if set.
 * - Otherwise ("last"): restore that project's own last tab, or jump straight to a
 *   running assistant/shell in that project, or fall back to the last project tab used.
 */
export function resolveProjectTab(
  project: DesktopProject,
  remoteTerminals: TerminalSession[],
  allProjects: DesktopProject[]
): ProjectTabId {
  const { defaultProjectTab, perProjectTab, lastProjectTab } = useUiStore.getState();
  if (defaultProjectTab !== "last") return defaultProjectTab;
  if (perProjectTab[project.id]) return perProjectTab[project.id];
  const projectTerms = remoteTerminals.filter((t) => belongsToProject(t, project, allProjects));
  if (projectTerms.some((t) => t.type === "assistant")) return "assistant";
  if (projectTerms.some((t) => t.type === "shell")) return "terminal";
  return lastProjectTab;
}

/**
 * An alert or confirmation, in the app's own style. Same shape as React
 * Native's Alert.alert: no buttons means a single OK.
 */
export function showAlert(title: string, message?: string, buttons?: DialogButton[]) {
  const request: DialogRequest = {
    id: nextDialog++,
    title,
    message,
    buttons: buttons?.length ? buttons : [{ text: "OK" }],
  };
  useUiStore.setState((state) => ({ dialogs: [...state.dialogs, request] }));
}

/** Resolves true when the confirming button is pressed. */
export function confirm(
  title: string,
  message: string,
  confirmText: string,
  destructive = false
): Promise<boolean> {
  return new Promise((resolve) => {
    showAlert(title, message, [
      { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
      { text: confirmText, style: destructive ? "destructive" : "default", onPress: () => resolve(true) },
    ]);
  });
}
