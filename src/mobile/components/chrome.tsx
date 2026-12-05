import { useEffect } from "react";
import { Folder, GitBranch, PanelsLeftBottom, Terminal } from "lucide-react";
import panelsDark from "@/assets/panels-left-bottom-dark.png?inline";
import panelsLight from "@/assets/panels-left-bottom-light.png?inline";
import { cn } from "@/lib/utils";
import {
  mountTabBar,
  useNativeChrome,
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

const TABS: (NativeTab & { id: TabId; icon: typeof Folder })[] = [
  { id: "projects", title: "Projects", sfSymbol: "folder", icon: Folder },
  { id: "git", title: "Git", sfSymbol: "arrow.trianglehead.branch", icon: GitBranch },
  { id: "assistant", title: "Apps", sfSymbol: "sidebar.left", icon: PanelsLeftBottom },
  { id: "terminal", title: "Terminal", sfSymbol: "apple.terminal", icon: Terminal },
];

/**
 * The tab bar. Native where UIKit can draw it (and move it to a side rail on
 * iPhone Duo); an HTML bar at the bottom everywhere else.
 */
export function TabBar() {
  const nativeChrome=useNativeChrome();
  useEffect(()=>{
    const root=document.documentElement;root.classList.toggle("native-chrome",nativeChrome);root.classList.toggle("html-chrome",!nativeChrome);
  },[nativeChrome]);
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

  useEffect(() => {
    if (!nativeChrome) return;
    return mountTabBar(
      TABS.map(({ id, title, sfSymbol }) => ({
        id, title, sfSymbol,
        image: id === "assistant" ? (light ? panelsLight : panelsDark) : undefined,
      })),
      useUiStore.getState().tab,
      primaryHex(),
      (id) => useUiStore.getState().setTab(id as TabId, useConnectionStore.getState().activeProject?.id)
    );
  }, [theme, light, customTheme, nativeChrome]);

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
