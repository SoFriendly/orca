// Tab bar and navigation buttons drawn by UIKit (iOS 26+), through our fork of
// tauri-plugin-system-components. UIKit decides where they go: a tab bar and
// navigation bar on a regular iPhone, a vertical rail beside the status area
// on iPhone Duo. Everywhere else `nativeChrome` stays false and the HTML
// equivalents in components/chrome.tsx render instead.
import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  configureTabBar,
  createComponent,
  hideTabBar,
  onComponentEvent,
  onTabBarLayoutChanged,
  onTabSelected,
  removeComponent,
  removeTabBar,
  selectTab,
  setBadge,
  showTabBar,
  updateComponent,
} from "./systemComponents";
import { hslToHex } from "@/lib/colorUtils";
import { isIOS } from "../lib/platform";

export function primaryHex(): string {
  try {
    return hslToHex(getComputedStyle(document.documentElement).getPropertyValue("--primary").trim());
  } catch {
    return "#7c5cdb";
  }
}

export interface NativeTab {
  id: string;
  title: string;
  sfSymbol: string;
  image?: string;
}

/** Decided once, before React mounts. */
export let nativeChrome = false;
export function useNativeChrome() {
  return nativeChrome;
}


export async function initializeChrome() {
  if (isIOS) {
    nativeChrome = await invoke<boolean>("supports_native_chrome").catch(() => false);
  }
  document.documentElement.classList.toggle("native-chrome", nativeChrome);
  document.documentElement.classList.toggle("html-chrome", !nativeChrome);
}

const EDGES = ["top", "right", "bottom", "left"] as const;

let ready = false;
let sheets = 0;

/** One choice in a navigation button's system menu. */
export interface NativeMenuItem {
  id: string;
  title: string;
  sfSymbol?: string;
  subtitle?: string;
  destructive?: boolean;
}

interface NavButton {
  image?: string;
  sfSymbol: string;
  anchor: "leading" | "trailing";
  label: string;
  tint?: string;
  /** With a menu, a tap opens it and the choice goes to `select`. */
  menu: NativeMenuItem[];
  click: () => void;
  select: (itemId: string) => void;
  shown: boolean;
}
const buttons = new Map<string, NavButton>();
let listeningForButtons = false;

// Components can't be hidden, so buttons are removed and recreated around sheets.
function syncButtons(show: boolean) {
  if (!ready) return;
  for (const [id, button] of buttons) {
    if (show && !button.shown) {
      button.shown = true;
      createComponent({
        id,
        kind: "button",
        navigation: button.anchor,
        props: {
          sfSymbol: button.sfSymbol,
          image: button.image,
          label: button.label,
          ...(button.tint ? { tint: button.tint } : {}),
          ...(button.menu.length ? { menu: button.menu } : {}),
        },
      }).catch(() => {});
    } else if (!show && button.shown) {
      button.shown = false;
      removeComponent(id).catch(() => {});
    }
  }
}

function sync() {
  if (!nativeChrome || !ready) return;
  const hidden = sheets > 0;
  (hidden ? hideTabBar() : showTabBar()).catch(() => {});
  syncButtons(!hidden);
}

/** The safe-area insets at the sides, which CSS knows and JS has to ask it for. */
function safeAreaSides(): { left: number; right: number } {
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;visibility:hidden;padding-left:env(safe-area-inset-left);padding-right:env(safe-area-inset-right)";
  document.body.appendChild(probe);
  const style = getComputedStyle(probe);
  const sides = { left: parseFloat(style.paddingLeft) || 0, right: parseFloat(style.paddingRight) || 0 };
  probe.remove();
  return sides;
}

/** Mount the native tab bar. Returns the cleanup. */
export function mountTabBar(
  tabs: NativeTab[],
  selectedId: string,
  tint: string,
  onSelect: (id: string) => void
): () => void {
  let live = true;
  let tabListener: { unregister: () => void } | undefined;
  let layoutListener: { unregister: () => void } | undefined;
  const root = document.documentElement;

  onTabBarLayoutChanged((insets) => {
    if (!live) return;
    for (const edge of EDGES) root.style.setProperty(`--native-inset-${edge}`, `${insets[edge]}px`);
    // A side inset well past the safe area is UIKit's vertical rail (iPhone Duo):
    // the buttons live there, not across the top of the page.
    const safe = safeAreaSides();
    const hasSideRail =
      insets.left > safe.left + 24 ||
      insets.right > safe.right + 24 ||
      ((insets.left >= 64 || insets.right >= 64) && insets.bottom <= 44);
    root.classList.toggle("native-rail", hasSideRail);
  })
    .then(async (subscription) => {
      if (!live) return subscription.unregister();
      layoutListener = subscription;
      await configureTabBar({ items: tabs, selectedId, tint, layout: "adaptive" });
      if (!live) return;
      ready = true;
      root.classList.add("native-adaptive");
      sync();
    })
    .catch((err) => console.warn("[chrome] native tab bar unavailable:", err));

  onTabSelected(({ id }) => onSelect(id)).then(
    (listener) => {
      if (live) tabListener = listener;
      else listener.unregister();
    },
    () => {}
  );

  return () => {
    live = false;
    tabListener?.unregister();
    layoutListener?.unregister();
    ready = false;
    for (const button of buttons.values()) button.shown = false;
    root.classList.remove("native-adaptive", "native-rail");
    for (const edge of EDGES) root.style.removeProperty(`--native-inset-${edge}`);
    removeTabBar().catch(() => {});
  };
}

export const selectNativeTab = (id: string) => {
  if (nativeChrome) selectTab(id).catch(() => {});
};

export const setNativeTabBadge = (id: string, value?: string) => {
  if (nativeChrome && ready) setBadge(id, value).catch(() => {});
};

/**
 * A button in the system navigation bar (or Duo's rail). With `menu`, tapping it
 * opens a system menu and the chosen item's id goes to `onSelect`. No-op without
 * native chrome.
 */
export function useNativeButton(
  id: string,
  options: {
    image?: string;
    sfSymbol: string;
    anchor: "leading" | "trailing";
    label: string;
    tint?: string;
    menu?: NativeMenuItem[];
  },
  onClick: () => void,
  onSelect?: (itemId: string) => void
) {
  const click = useRef(onClick);
  click.current = onClick;
  const select = useRef(onSelect);
  select.current = onSelect;
  const { image, sfSymbol, anchor, label, tint } = options;
  const menuKey = JSON.stringify(options.menu ?? []);

  useEffect(() => {
    if (!nativeChrome) return;
    if (!listeningForButtons) {
      listeningForButtons = true;
      onComponentEvent((event) => {
        if (event.event === "click") buttons.get(event.id)?.click();
        else if (event.event === "select" && event.detail) buttons.get(event.id)?.select(event.detail);
      }).catch(() => {});
    }
    buttons.set(id, {
      image,
      sfSymbol,
      anchor,
      label,
      tint,
      menu: JSON.parse(menuKey),
      click: () => click.current(),
      select: (itemId) => select.current?.(itemId),
      shown: false,
    });
    syncButtons(sheets === 0);
    return () => {
      if (buttons.get(id)?.shown) removeComponent(id).catch(() => {});
      buttons.delete(id);
    };
    // Symbol, tint and menu changes are applied in place below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, anchor, label]);

  useEffect(() => {
    const button = nativeChrome && buttons.get(id);
    if (!button) return;
    const sameLook = button.sfSymbol === sfSymbol && button.image === image && button.tint === tint;
    const sameMenu = JSON.stringify(button.menu) === menuKey;
    if (sameLook && sameMenu) return;
    button.image = image;
    button.sfSymbol = sfSymbol;
    button.tint = tint;
    button.menu = JSON.parse(menuKey);
    if (!button.shown) return;
    updateComponent(id, {
      ...(sameLook ? {} : { sfSymbol, image, ...(tint ? { tint } : {}) }),
      // An empty list clears the menu, so taps click again.
      ...(sameMenu ? {} : { menu: button.menu }),
    }).catch(() => {});
  }, [id, sfSymbol, image, tint, menuKey]);
}

/** Call in anything that covers the screen: the native chrome steps aside for it. */
export function useCoversScreen(active = true) {
  useEffect(() => {
    if (!active) return;
    sheets++;
    sync();
    return () => {
      sheets--;
      sync();
    };
  }, [active]);
}
