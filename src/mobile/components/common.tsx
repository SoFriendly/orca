import { useEffect, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  FolderGit2,
  GitBranch,
  Loader2,
  Monitor,
  MonitorOff,
  MoreHorizontal,
  Plus,
  Settings,
  X,
} from "lucide-react";
import { belongsToProject, type TerminalSession } from "@/lib/terminalSessions";
import { cn } from "@/lib/utils";
import type { Branch } from "@/types";
import { useConnectionStore, type DesktopProject } from "../stores/connectionStore";
import { useGitStore } from "../stores/gitStore";
import { confirm, resolveProjectTab, showAlert, useUiStore } from "../stores/uiStore";
import { haptics } from "../lib/platform";
import { primaryHex } from "../native/chrome";
import { nativeSheets, useNativeSheet, type SheetRow } from "../native/sheets";
import { EmptyState, MButton, Sheet, TextInput, TopBar, type BarAction } from "./ui";

const errorText = (err: unknown, fallback: string) =>
  err instanceof Error ? err.message : typeof err === "string" && err ? err : fallback;

/** Summarize active assistants/shells for a project (e.g. "1 assistant · 2 shells"). */
export function sessionSummary(
  project: DesktopProject,
  terminals: TerminalSession[],
  allProjects: DesktopProject[]
): string {
  let assistants = 0;
  let shells = 0;
  for (const t of terminals) {
    if (!belongsToProject(t, project, allProjects)) continue;
    if (t.type === "assistant") assistants++;
    else shells++;
  }
  const parts: string[] = [];
  if (assistants) parts.push(`${assistants} assistant${assistants === 1 ? "" : "s"}`);
  if (shells) parts.push(`${shells} shell${shells === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

/** The buttons every screen carries: desktop connection (leading) and settings (trailing). */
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
        label: connected ? desktopName || "Connected" : "Not connected",
        sfSymbol: connected ? "desktopcomputer" : "desktopcomputer.trianglebadge.exclamationmark",
        icon: connected ? Monitor : MonitorOff,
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
 * The bar on the project tabs: quick project switcher pill and branch picker pill.
 * Both open native sheets in place without forcing a tab switch.
 */
export function ProjectBar() {
  const actions = useBarActions();
  const project = useConnectionStore((s) => s.activeProject);
  const openCount = useConnectionStore((s) => s.openProjects.length);
  const gitStatus = useGitStore((s) => s.status);
  const gitLoading = useGitStore((s) => s.loading);
  const setShowProjectSwitcher = useUiStore((s) => s.setShowProjectSwitcher);

  return (
    <TopBar {...actions} title={project?.name ?? "Orca"}>
      {project && (
        <div className="flex min-w-0 max-w-full items-center gap-1.5 py-1">
          <button
            type="button"
            aria-label={`Switch project (${project.name})`}
            className="m-pressable flex min-w-0 items-center gap-1.5 rounded-full border border-border/80 bg-card/90 px-3 py-1.5 shadow-sm"
            onClick={() => {
              haptics.selection();
              setShowProjectSwitcher(true);
            }}
          >
            <FolderGit2 className="size-3.5 shrink-0 text-primary" />
            <span className="truncate text-[14px] font-semibold text-foreground">{project.name}</span>
            {openCount > 1 && (
              <span className="shrink-0 rounded-full bg-primary/15 px-1.5 text-[10px] font-semibold text-primary">
                {openCount}
              </span>
            )}
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
          </button>

          <button
            type="button"
            aria-label={`Switch branch (${gitStatus?.branch || "loading"})`}
            className="m-pressable flex min-w-0 shrink items-center gap-1.5 rounded-full border border-border/80 bg-card/90 px-3 py-1.5 shadow-sm"
            onClick={() => {
              haptics.selection();
              useGitStore.getState().setShowBranchPicker(true);
            }}
          >
            <GitBranch className="size-3.5 shrink-0 text-primary" />
            <span className="truncate text-[14px] font-medium text-foreground">
              {gitStatus?.branch ?? (gitLoading ? "…" : "HEAD")}
            </span>
            {!!gitStatus?.behind && (
              <span className="flex shrink-0 items-center gap-0.5 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                <ArrowDown className="size-2.5" />
                {gitStatus.behind}
              </span>
            )}
            {!!gitStatus?.ahead && (
              <span className="flex shrink-0 items-center gap-0.5 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                <ArrowUp className="size-2.5" />
                {gitStatus.ahead}
              </span>
            )}
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        </div>
      )}
    </TopBar>
  );
}

/**
 * Quick project switcher sheet (native Liquid Glass on iOS). Mounted once at the root
 * so switching between multiple open projects works from Git, Assistant, or Terminal
 * without losing your current tab.
 */
export function ProjectSwitcher() {
  const open = useUiStore((s) => s.showProjectSwitcher);
  const setOpen = useUiStore((s) => s.setShowProjectSwitcher);
  const setTab = useUiStore((s) => s.setTab);
  const tab = useUiStore((s) => s.tab);
  const connected = useConnectionStore((s) => s.status === "connected");
  const desktopName = useConnectionStore((s) => s.desktopDeviceName);
  const activeProject = useConnectionStore((s) => s.activeProject);
  const openProjects = useConnectionStore((s) => s.openProjects);
  const availableProjects = useConnectionStore((s) => s.availableProjects);
  const remoteTerminals = useConnectionStore((s) => s.remoteTerminals);

  const isOpen = open && connected;
  const openIds = new Set(openProjects.map((p) => p.id));
  const recentOthers = [...availableProjects]
    .filter((p) => !openIds.has(p.id))
    .sort((a, b) => new Date(b.lastOpened || 0).getTime() - new Date(a.lastOpened || 0).getTime())
    .slice(0, 4);

  const switchTo = (project: DesktopProject) => {
    const conn = useConnectionStore.getState();
    conn.openProject(project);
    haptics.selection();
    setOpen(false);
    if (tab === "projects") {
      const nextTab = resolveProjectTab(project, conn.remoteTerminals, conn.availableProjects);
      setTab(nextTab, project.id);
    } else {
      setTab(tab, project.id);
    }
  };

  const closeActive = (projectId: string) => {
    useConnectionStore.getState().closeProject(projectId);
    useUiStore.getState().forgetProjectTab(projectId);
    haptics.impact("light");
    const next = useConnectionStore.getState().activeProject;
    setOpen(false);
    if (!next) setTab("projects");
  };

  const rows: SheetRow[] = [
    {
      id: "header",
      kind: "header",
      label: openProjects.length > 1 ? `Open Projects (${openProjects.length})` : "Projects",
      detail: desktopName || "Desktop",
      sfSymbol: "folder.fill",
    },
    ...openProjects.map((p) => {
      const summary = sessionSummary(p, remoteTerminals, availableProjects);
      const isCurrent = p.id === activeProject?.id;
      return {
        id: `open:${p.id}`,
        label: p.name,
        detail: summary || (isCurrent ? "Active" : p.path.split("/").slice(-2).join("/")),
        sfSymbol: isCurrent ? "checkmark.circle.fill" : "folder.fill",
      };
    }),
    ...recentOthers.map((p) => {
      const summary = sessionSummary(p, remoteTerminals, availableProjects);
      return {
        id: `recent:${p.id}`,
        label: p.name,
        detail: summary || "Recent",
        sfSymbol: "clock",
      };
    }),
    { id: "all", label: "All Projects…", sfSymbol: "square.grid.2x2" },
    ...(activeProject
      ? [{ id: `close:${activeProject.id}`, label: `Close ${activeProject.name}`, sfSymbol: "xmark.circle", destructive: true }]
      : []),
  ];

  const useNative = nativeSheets();
  useNativeSheet(
    "project-switcher",
    isOpen && useNative,
    rows,
    {
      onClose: () => setOpen(false),
      onRow: (rowId) => {
        if (rowId === "all") {
          setOpen(false);
          setTab("projects");
          return;
        }
        if (rowId.startsWith("close:")) {
          closeActive(rowId.slice("close:".length));
          return;
        }
        const id = rowId.replace(/^(open|recent):/, "");
        const target =
          openProjects.find((p) => p.id === id) ?? availableProjects.find((p) => p.id === id);
        if (target) switchTo(target);
      },
    },
    primaryHex()
  );

  return (
    <Sheet
      open={isOpen && !useNative}
      onClose={() => setOpen(false)}
      title="Projects"
      icon={<FolderGit2 className="size-5 text-primary" />}
    >
      <div className="space-y-4">
        {openProjects.length > 0 && (
          <div className="space-y-1">
            {openProjects.map((project) => {
              const isCurrent = project.id === activeProject?.id;
              const summary = sessionSummary(project, remoteTerminals, availableProjects);
              return (
                <div
                  key={project.id}
                  className={cn(
                    "flex items-center rounded-xl",
                    isCurrent ? "bg-primary/10" : "bg-transparent"
                  )}
                >
                  <button
                    className="m-pressable flex min-h-11 min-w-0 flex-1 items-center gap-2.5 px-3 py-2 text-left"
                    onClick={() => switchTo(project)}
                  >
                    <FolderGit2 className={cn("size-4 shrink-0", isCurrent ? "text-primary" : "text-muted-foreground")} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[15px] font-medium text-foreground">{project.name}</span>
                      {summary && <span className="block truncate text-xs text-muted-foreground">{summary}</span>}
                    </span>
                    {isCurrent && <Check className="size-4 shrink-0 text-primary" />}
                  </button>
                  <button
                    aria-label={`Close ${project.name}`}
                    className="m-pressable flex size-11 shrink-0 items-center justify-center text-muted-foreground"
                    onClick={() => closeActive(project.id)}
                  >
                    <X className="size-4" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        {recentOthers.length > 0 && (
          <div className="border-t border-border pt-3">
            <div className="mb-1.5 px-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              Recent
            </div>
            <div className="space-y-1">
              {recentOthers.map((project) => (
                <button
                  key={project.id}
                  className="m-pressable flex min-h-11 w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left"
                  onClick={() => switchTo(project)}
                >
                  <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate text-[15px] text-foreground">{project.name}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        <MButton
          variant="outline"
          className="w-full"
          onClick={() => {
            setOpen(false);
            setTab("projects");
          }}
        >
          All Projects
        </MButton>
      </div>
    </Sheet>
  );
}

/**
 * Global Branch Picker (native Liquid Glass sheet on iOS). Mounted once at the root
 * so tapping the branch pill works on Git, Assistant, and Terminal alike.
 */
export function BranchPicker() {
  const open = useGitStore((s) => s.showBranchPicker);
  const branches = useGitStore((s) => s.branches);
  const connected = useConnectionStore((s) => s.status === "connected");
  const projectPath = useConnectionStore((s) => s.activeProject?.path ?? "");
  const { setShowBranchPicker, checkoutBranch, createBranch } = useGitStore.getState();

  const [newName, setNewName] = useState("");
  const [switching, setSwitching] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [naming, setNaming] = useState(false);

  const active = open && connected && !!projectPath;

  useEffect(() => {
    if (!active) setNaming(false);
  }, [active]);

  const checkout = async (branch: Branch) => {
    if (branch.isHead) return setShowBranchPicker(false);
    setSwitching(branch.name);
    try {
      await checkoutBranch(projectPath, branch.name);
      setShowBranchPicker(false);
      haptics.notify("success");
    } catch (err) {
      showAlert("Error", errorText(err, "Failed to checkout branch"));
    } finally {
      setSwitching(null);
    }
  };

  const create = async () => {
    const name = newName.trim();
    if (!name) return;
    setCreating(true);
    try {
      await createBranch(projectPath, name);
      setNewName("");
      haptics.notify("success");
      setNaming(false);
    } catch (err) {
      showAlert("Error", errorText(err, "Failed to create branch"));
    } finally {
      setCreating(false);
    }
  };

  const local = branches.filter((b) => !b.isRemote);
  const native = nativeSheets() && !naming;

  useNativeSheet(
    "branches",
    active && native,
    [
      { id: "header", kind: "header", label: "Branches", detail: `${local.length} local`, sfSymbol: "arrow.triangle.branch" },
      ...local.map((b) => ({
        id: `branch:${b.name}`,
        label: b.name,
        ...(b.isHead ? { detail: "Current branch" } : {}),
        sfSymbol: b.isHead ? "checkmark.circle.fill" : "arrow.triangle.branch",
      })),
      { id: "new", label: "New Branch…", sfSymbol: "plus.circle" },
    ],
    {
      onClose: () => setShowBranchPicker(false),
      onRow: (rowId) => {
        if (rowId === "new") return setNaming(true);
        const branch = local.find((b) => `branch:${b.name}` === rowId);
        if (branch) checkout(branch);
      },
    },
    primaryHex()
  );

  return (
    <Sheet
      open={active && !native}
      onClose={() => setShowBranchPicker(false)}
      title={naming ? "New Branch" : "Switch Branch"}
      icon={<GitBranch className="size-5 text-primary" />}
    >
      {!naming && (
        <div className="space-y-1">
          {local.map((branch) => (
            <button
              key={branch.name}
              disabled={switching !== null}
              onClick={() => checkout(branch)}
              className={cn(
                "m-pressable flex min-h-11 w-full items-center gap-2.5 rounded-xl px-3 text-left disabled:opacity-60",
                branch.isHead ? "bg-primary/10 text-foreground" : "text-muted-foreground"
              )}
            >
              <GitBranch className={cn("size-4 shrink-0", branch.isHead && "text-primary")} />
              <span className="min-w-0 flex-1 truncate text-[15px]">{branch.name}</span>
              {switching === branch.name && <Loader2 className="size-4 shrink-0 animate-spin" />}
              {branch.isHead && <Check className="size-4 shrink-0 text-primary" />}
            </button>
          ))}
        </div>
      )}
      <form
        className={cn("flex gap-2", !naming && "mt-4 border-t border-border pt-4")}
        onSubmit={(e) => {
          e.preventDefault();
          create();
        }}
      >
        <TextInput
          className="min-w-0 flex-1"
          placeholder="New branch name"
          aria-label="New branch name"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          enterKeyHint="done"
          autoFocus={naming}
        />
        <MButton
          type="submit"
          className="h-12 w-12 shrink-0 px-0"
          aria-label="Create branch"
          loading={creating}
          disabled={!newName.trim()}
          icon={<Plus className="size-5" />}
        />
      </form>
    </Sheet>
  );
}

/**
 * What a project tab shows when it can't work yet: not connected, or no
 * project chosen. Returns null when the tab should render normally.
 */
export function ProjectGate({ what }: { what: string }) {
  const status = useConnectionStore((s) => s.status);
  const desktopName = useConnectionStore((s) => s.desktopDeviceName);
  const hasPortal = useConnectionStore((s) => !!s.activePortalId);
  const project = useConnectionStore((s) => s.activeProject);
  const openSheet = useUiStore((s) => s.openSheet);
  const setTab = useUiStore((s) => s.setTab);

  if (status === "connecting" || status === "pairing") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-8 py-12 text-center">
        <Loader2 className="mb-3 size-7 animate-spin text-primary" />
        <h2 className="text-base font-semibold text-foreground">
          Connecting to {desktopName || "desktop"}…
        </h2>
        {project && (
          <p className="mt-1.5 text-sm text-muted-foreground">Restoring {project.name}</p>
        )}
      </div>
    );
  }

  if (status !== "connected") {
    return (
      <EmptyState
        icon={MonitorOff}
        title="Not connected"
        message={
          hasPortal
            ? `Can't reach ${desktopName || "your desktop"} right now.`
            : `Connect to your desktop to use ${what}.`
        }
      >
        <div className="flex gap-3">
          {hasPortal && (
            <MButton variant="outline" onClick={() => useConnectionStore.getState().connect()}>
              Try Again
            </MButton>
          )}
          <MButton onClick={() => openSheet("connect")}>
            {hasPortal ? "Desktops" : "Connect Desktop"}
          </MButton>
        </div>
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
