import { create } from "zustand";
import { persist } from "zustand/middleware";
import { invoke } from "@tauri-apps/api/core";
import type { CustomThemeColors } from "@/types";
import { generateCustomThemeCSS, hslToHex } from "@/lib/colorUtils";

/** What the person chose. "system" follows the phone's light/dark appearance. */
export type ThemeOption = "system" | "dark" | "tokyo" | "light" | "custom";
/** The palette actually on screen. */
export type ResolvedTheme = Exclude<ThemeOption, "system">;

interface ThemeStore {
  theme: ThemeOption;
  /** `theme` with "system" worked out. Use this to draw. */
  resolved: ResolvedTheme;
  /** Whether the palette on screen is a light one (status bar, xterm colours). */
  light: boolean;
  customTheme: CustomThemeColors | null;
  syncWithDesktop: boolean;
  setTheme: (theme: ThemeOption) => void;
  setSyncWithDesktop: (sync: boolean) => void;
  syncFromDesktop: (theme: string, customTheme?: CustomThemeColors | null) => void;
  /** Put the current choice on screen. Called at startup and whenever anything it depends on changes. */
  apply: () => void;
}

const THEME_CLASSES = ["dark", "tokyo", "custom"];
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");

// Automatic uses the phone app's two house palettes: Light, and Orca Indigo for dark.
const resolve = (theme: ThemeOption): ResolvedTheme =>
  theme === "system" ? (systemDark.matches ? "tokyo" : "light") : theme;

const isLight = (resolved: ResolvedTheme, custom: CustomThemeColors | null) =>
  resolved === "light" || (resolved === "custom" && custom?.baseTheme === "light");

// UIKit's glass (tab bar, navigation buttons, iPhone Duo's rail), the keyboard and
// the status bar follow the system appearance by themselves. That is right for the
// automatic theme; a fixed theme has to pin them to match it. The native backdrop
// is painted in the page colour too, so nothing else shows behind the page.
function syncNative(theme: ThemeOption, light: boolean) {
  let background = light ? [255, 255, 255] : [18, 18, 18];
  try {
    const hex = hslToHex(getComputedStyle(document.documentElement).getPropertyValue("--background").trim());
    const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    if (!rgb.some(Number.isNaN)) background = rgb;
  } catch {
    // Keep the fallback.
  }
  const appearance = theme === "system" ? "system" : light ? "light" : "dark";
  invoke("set_appearance", { appearance, background }).catch(() => {});
}

export const useThemeStore = create<ThemeStore>()(
  persist(
    (set, get) => ({
      theme: "system",
      resolved: resolve("system"),
      light: !systemDark.matches,
      customTheme: null,
      syncWithDesktop: false,

      setTheme: (theme) => {
        set({ theme });
        get().apply();
      },

      setSyncWithDesktop: (sync) => set({ syncWithDesktop: sync }),

      syncFromDesktop: (theme, customTheme) => {
        if (!["dark", "tokyo", "light", "custom"].includes(theme)) return;
        if (theme === "custom" && !customTheme) return;
        set({
          theme: theme as ThemeOption,
          customTheme: theme === "custom" ? customTheme! : get().customTheme,
        });
        get().apply();
      },

      apply: () => {
        const { theme, customTheme } = get();
        const resolved = resolve(theme);
        const light = isLight(resolved, customTheme);
        const root = document.documentElement;
        root.classList.remove(...THEME_CLASSES);
        document.getElementById("custom-theme-style")?.remove();

        if (resolved === "custom" && customTheme?.colors) {
          const style = document.createElement("style");
          style.id = "custom-theme-style";
          style.textContent = generateCustomThemeCSS(customTheme.colors);
          document.head.appendChild(style);
          root.classList.add("custom");
        } else if (resolved === "custom") {
          // Following a desktop custom theme that hasn't arrived yet.
          root.classList.add("dark");
        } else if (resolved !== "light") {
          root.classList.add(resolved);
        }
        root.style.colorScheme = light ? "light" : "dark";
        syncNative(theme, light);
        if (resolved !== get().resolved || light !== get().light) set({ resolved, light });
      },
    }),
    {
      name: "orca-mobile-theme",
      partialize: (state) => ({
        theme: state.theme,
        customTheme: state.customTheme,
        syncWithDesktop: state.syncWithDesktop,
      }),
      onRehydrateStorage: () => (state) => state?.apply(),
    }
  )
);

// The phone switched between light and dark (by hand, or on its schedule).
systemDark.addEventListener("change", () => {
  if (useThemeStore.getState().theme === "system") useThemeStore.getState().apply();
});
