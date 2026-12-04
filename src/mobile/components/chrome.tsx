import { useEffect } from "react";
import { Bot, GitBranch, LayoutGrid, Terminal } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  mountTabBar,
  nativeChrome,
  primaryHex,
  selectNativeTab,
  setNativeTabBadge,
  type NativeTab,
} from "../native/chrome";
import { haptics } from "../lib/platform";
import { useConnectionStore } from "../stores/connectionStore";
import { useGitStore } from "../stores/gitStore";
import { useThemeStore } from "../stores/themeStore";
import { useUiStore, type TabId } from "../stores/uiStore";

/** Exact Lucide SVG markup matching desktop Orca's sidebar icons. */
const DESKTOP_ICON_PATHS: Record<TabId, string> = {
  projects:
    '<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>',
  git:
    '<path d="M15 6a9 9 0 0 0-9 9V3"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/>',
  assistant:
    '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
  terminal:
    '<path d="M12 19h8"/><path d="m4 17 6-6-6-6"/>',
};

const TABS: (NativeTab & { id: TabId; icon: typeof Bot })[] = [
  { id: "projects", title: "Projects", sfSymbol: "square.grid.2x2", icon: LayoutGrid },
  { id: "git", title: "Git", sfSymbol: "arrow.trianglehead.branch", icon: GitBranch },
  { id: "assistant", title: "Assistant", sfSymbol: "sparkles", icon: Bot },
  { id: "terminal", title: "Terminal", sfSymbol: "apple.terminal", icon: Terminal },
];

const iconCache = new Map<string, string>();

/** Rasterize a desktop Lucide icon to a crisp @3x PNG data URL for UITabBarItem. */
function renderDesktopTabIcon(id: TabId, color: string): Promise<string | undefined> {
  const key = `${id}:${color}`;
  const cached = iconCache.get(key);
  if (cached) return Promise.resolve(cached);

  // 78x78 px = 26pt @3x (matches ImageUtil.icon side: 26 in tauri-plugin-system-components).
  // Inset slightly via viewBox padding so optical size matches native UIKit tab glyphs.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="78" height="78" viewBox="-2 -2 28 28" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${DESKTOP_ICON_PATHS[id]}</svg>`;
  const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 78;
        canvas.height = 78;
        const ctx = canvas.getContext("2d");
        if (!ctx) return resolve(undefined);
        ctx.drawImage(img, 0, 0, 78, 78);
        const png = canvas.toDataURL("image/png");
        iconCache.set(key, png);
        resolve(png);
      } catch {
        resolve(undefined);
      }
    };
    img.onerror = () => resolve(undefined);
    img.src = src;
  });
}

/**
 * The tab bar. Native where UIKit can draw it (and move it to a side rail on
 * iPhone Duo); an HTML bar at the bottom everywhere else.
 */
export function TabBar() {
  const tab = useUiStore((s) => s.tab);
  const setTab = useUiStore((s) => s.setTab);
  const theme = useThemeStore((s) => s.resolved);
  const light = useThemeStore((s) => s.light);
  const customTheme = useThemeStore((s) => s.customTheme);
  const connected = useConnectionStore((s) => s.status === "connected");
  const activeProjectId = useConnectionStore((s) => s.activeProject?.id);
  const gitStatus = useGitStore((s) => s.status);
  const diffs = useGitStore((s) => s.diffs);

  const changedCount =
    connected && activeProjectId
      ? new Set([
          ...(gitStatus?.staged || []),
          ...(gitStatus?.unstaged || []),
          ...(gitStatus?.untracked || []),
          ...diffs.map((d) => d.path),
        ]).size
      : 0;
  const gitBadge = changedCount > 0 ? String(changedCount) : undefined;

  // Remounted when the theme changes so the desktop icons and selected-tab tint follow it.
  useEffect(() => {
    if (!nativeChrome) return;
    let cancelled = false;
    let unmount: (() => void) | undefined;
    const strokeColor = light ? "#1c1c1e" : "#f2f2f7";

    Promise.all(
      TABS.map(async ({ id, title, sfSymbol }) => {
        const image = await renderDesktopTabIcon(id, strokeColor);
        return { id, title, sfSymbol, ...(image ? { image } : {}) };
      })
    ).then((items) => {
      if (cancelled) return;
      unmount = mountTabBar(
        items,
        useUiStore.getState().tab,
        primaryHex(),
        (id) => useUiStore.getState().setTab(id as TabId, useConnectionStore.getState().activeProject?.id)
      );
    });

    return () => {
      cancelled = true;
      unmount?.();
    };
  }, [theme, light, customTheme]);

  // A tab chosen in code moves the native bar too.
  useEffect(() => {
    selectNativeTab(tab);
  }, [tab]);

  // Reflect uncommitted changes as a native badge on the Git tab.
  useEffect(() => {
    setNativeTabBadge("git", gitBadge);
  }, [gitBadge, theme, customTheme]);

  if (nativeChrome) return null;
  return (
    <nav
      className="flex shrink-0 border-t border-border bg-card/95 backdrop-blur-md"
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
    >
      {TABS.map(({ id, title, icon: Icon }) => (
        <button
          key={id}
          onClick={() => {
            haptics.selection();
            setTab(id, activeProjectId);
          }}
          aria-current={tab === id ? "page" : undefined}
          className={cn(
            "m-pressable relative flex h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium",
            tab === id ? "text-primary" : "text-muted-foreground"
          )}
        >
          <span className="relative">
            <Icon className="size-[22px]" />
            {id === "git" && gitBadge && (
              <span className="absolute -right-2.5 -top-1 flex min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold leading-4 text-primary-foreground">
                {gitBadge}
              </span>
            )}
          </span>
          {title}
        </button>
      ))}
    </nav>
  );
}
