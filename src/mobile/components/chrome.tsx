import { useEffect } from "react";
import { Bot, FolderGit2, GitBranch, SquareTerminal } from "lucide-react";
import { cn } from "@/lib/utils";
import { hslToHex } from "@/lib/colorUtils";
import { mountTabBar, nativeChrome, selectNativeTab, type NativeTab } from "../native/chrome";
import { haptics } from "../lib/platform";
import { useThemeStore } from "../stores/themeStore";
import { useUiStore, type TabId } from "../stores/uiStore";

const TABS: (NativeTab & { id: TabId; icon: typeof Bot })[] = [
  { id: "projects", title: "Projects", sfSymbol: "folder", icon: FolderGit2 },
  { id: "git", title: "Git", sfSymbol: "arrow.triangle.branch", icon: GitBranch },
  { id: "assistant", title: "Assistant", sfSymbol: "sparkles", icon: Bot },
  { id: "terminal", title: "Terminal", sfSymbol: "apple.terminal", icon: SquareTerminal },
];

function primaryHex(): string {
  try {
    return hslToHex(getComputedStyle(document.documentElement).getPropertyValue("--primary").trim());
  } catch {
    return "#7c5cdb";
  }
}

/**
 * The tab bar. Native where UIKit can draw it (and move it to a side rail on
 * iPhone Duo); an HTML bar at the bottom everywhere else.
 */
export function TabBar() {
  const tab = useUiStore((s) => s.tab);
  const setTab = useUiStore((s) => s.setTab);
  const theme = useThemeStore((s) => s.resolved);
  const customTheme = useThemeStore((s) => s.customTheme);

  // Remounted when the theme changes so the selected-tab tint follows it.
  useEffect(() => {
    if (!nativeChrome) return;
    return mountTabBar(
      TABS.map(({ id, title, sfSymbol }) => ({ id, title, sfSymbol })),
      useUiStore.getState().tab,
      primaryHex(),
      (id) => useUiStore.getState().setTab(id as TabId)
    );
  }, [theme, customTheme]);

  // A tab chosen in code (opening a project jumps to Git) moves the native bar too.
  useEffect(() => {
    selectNativeTab(tab);
  }, [tab]);

  if (nativeChrome) return null;
  return (
    <nav
      className="flex shrink-0 border-t border-border bg-card"
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
    >
      {TABS.map(({ id, title, icon: Icon }) => (
        <button
          key={id}
          onClick={() => {
            haptics.selection();
            setTab(id);
          }}
          aria-current={tab === id ? "page" : undefined}
          className={cn(
            "m-pressable flex h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium",
            tab === id ? "text-primary" : "text-muted-foreground"
          )}
        >
          <Icon className="size-[22px]" />
          {title}
        </button>
      ))}
    </nav>
  );
}
