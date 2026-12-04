import { ArrowDown, ArrowUp, ChevronDown, FolderGit2, GitBranch, MoreHorizontal, Settings, Wifi, WifiOff } from "lucide-react";
import { useConnectionStore } from "../stores/connectionStore";
import { useGitStore } from "../stores/gitStore";
import { confirm, useUiStore } from "../stores/uiStore";
import { haptics } from "../lib/platform";
import { EmptyState, MButton, TopBar, type BarAction } from "./ui";

/** The two buttons every screen carries: connection (leading) and settings (trailing). */
export function useBarActions(): { leading: BarAction[]; trailing: BarAction[] } {
  const status = useConnectionStore((s) => s.status);
  const desktopName = useConnectionStore((s) => s.desktopDeviceName);
  const openSheet = useUiStore((s) => s.openSheet);
  const screenMenu = useUiStore((s) => s.screenMenu);
  const connected = status === "connected";

  return {
    leading: [
      {
        id: "connection",
        label: connected ? "Connected" : "Not connected",
        sfSymbol: connected ? "wifi" : "wifi.slash",
        icon: connected ? Wifi : WifiOff,
        tint: connected ? "#22c55e" : "#ef4444",
        onPress: async () => {
          if (!connected) return openSheet("connect");
          if (await confirm("Disconnect", `Disconnect from ${desktopName || "desktop"}?`, "Disconnect", true)) {
            useConnectionStore.getState().disconnect();
            haptics.notify("warning");
          }
        },
      },
    ],
    trailing: [
      ...(screenMenu
        ? [
            {
              id: "screen-menu",
              label: screenMenu.label,
              sfSymbol: screenMenu.sfSymbol,
              icon: MoreHorizontal,
              onPress: () => {},
              menu: screenMenu.items,
              onSelect: screenMenu.onSelect,
            },
          ]
        : []),
      {
        id: "settings",
        label: "Settings",
        sfSymbol: "gearshape",
        icon: Settings,
        onPress: () => openSheet("settings"),
      },
    ],
  };
}

/**
 * The bar on the project tabs: the open project and its branch. Tapping the
 * branch opens the branch picker (which lives on the Git tab).
 */
export function ProjectBar() {
  const actions = useBarActions();
  const project = useConnectionStore((s) => s.activeProject);
  const gitStatus = useGitStore((s) => s.status);
  const setTab = useUiStore((s) => s.setTab);

  return (
    <TopBar {...actions} title={project?.name ?? "Orca"}>
      {project && (
        <button
          className="m-pressable flex min-w-0 max-w-full items-center gap-1.5 py-1"
          onClick={() => {
            setTab("git");
            useGitStore.getState().setShowBranchPicker(true);
          }}
        >
          <span className="truncate text-[15px] font-semibold text-foreground">{project.name}</span>
          <GitBranch className="ml-1 size-4 shrink-0 text-primary" />
          <span className="truncate text-[15px] font-medium text-foreground">{gitStatus?.branch || "main"}</span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
          {!!gitStatus?.behind && (
            <span className="flex shrink-0 items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10px] text-foreground">
              <ArrowDown className="size-2.5" />
              {gitStatus.behind}
            </span>
          )}
          {!!gitStatus?.ahead && (
            <span className="flex shrink-0 items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10px] text-foreground">
              <ArrowUp className="size-2.5" />
              {gitStatus.ahead}
            </span>
          )}
        </button>
      )}
    </TopBar>
  );
}

/**
 * What a project tab shows when it can't work yet: not connected, or no
 * project chosen. Returns null when the tab should render normally.
 */
export function ProjectGate({ what }: { what: string }) {
  const status = useConnectionStore((s) => s.status);
  const project = useConnectionStore((s) => s.activeProject);
  const openSheet = useUiStore((s) => s.openSheet);
  const setTab = useUiStore((s) => s.setTab);

  if (status !== "connected") {
    return (
      <EmptyState
        icon={WifiOff}
        title={status === "connecting" ? "Connecting..." : "Not connected"}
        message={`Connect to your desktop to use ${what}.`}
      >
        {status !== "connecting" && <MButton onClick={() => openSheet("connect")}>Connect Desktop</MButton>}
      </EmptyState>
    );
  }
  if (!project) {
    return (
      <EmptyState icon={FolderGit2} title="No project open" message={`Pick a project to use ${what}.`}>
        <MButton onClick={() => setTab("projects")}>Choose a Project</MButton>
      </EmptyState>
    );
  }
  return null;
}
