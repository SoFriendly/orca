import { create } from "zustand";

export type TabId = "projects" | "git" | "assistant" | "terminal";
export type SheetId = "connect" | "settings";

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
  ctrl: boolean;
  shift: boolean;
  toggleModifier: (key: "ctrl" | "shift") => void;
  tab: TabId;
  screenMenu: ScreenMenu | null;
  setScreenMenu: (menu: ScreenMenu | null) => void;
  sheet: SheetId | null;
  dialogs: DialogRequest[];
  setTab: (tab: TabId) => void;
  openSheet: (sheet: SheetId) => void;
  closeSheet: () => void;
  dismissDialog: (id: number) => void;
}

let nextDialog = 1;

export const useUiStore = create<UiStore>((set) => ({
  keyboardOpen: false,
  ctrl: false,
  shift: false,
  toggleModifier: (key) => set((state) => ({ [key]: !state[key] })),
  tab: "projects",
  sheet: null,
  dialogs: [],
  screenMenu: null,
  setScreenMenu: (screenMenu) => set({ screenMenu }),
  setTab: (tab) => set({ tab }),
  openSheet: (sheet) => set({ sheet }),
  closeSheet: () => set({ sheet: null }),
  dismissDialog: (id) => set((state) => ({ dialogs: state.dialogs.filter((d) => d.id !== id) })),
}));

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
