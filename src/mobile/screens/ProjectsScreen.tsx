import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  Bot,
  Download,
  FolderGit2,
  Loader2,
  Monitor,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  X,
} from "lucide-react";
import { belongsToProject } from "@/lib/terminalSessions";
import { cn } from "@/lib/utils";
import { useConnectionStore, type DesktopProject } from "../stores/connectionStore";
import { resolveProjectTab, showAlert, useUiStore } from "../stores/uiStore";
import { haptics, isIOS, relativeTime } from "../lib/platform";
import { remote } from "../lib/remote";
import { RefreshScroll } from "../components/RefreshScroll";
import { ReconnectingView, useBarActions } from "../components/common";
import { Field, MButton, SectionLabel, Sheet, TextInput, TopBar } from "../components/ui";

const errorText = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

function QuickAction({
  icon: Icon,
  title,
  subtitle,
  onPress,
}: {
  icon: typeof Download;
  title: string;
  subtitle: string;
  onPress: () => void;
}) {
  return (
    <button
      onClick={onPress}
      className="m-pressable flex w-full items-center gap-3.5 rounded-2xl border border-border/80 bg-card p-4 text-left shadow-sm"
    >
      <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/12 text-primary">
        <Icon className="size-5" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold text-foreground">{title}</div>
        <div className="text-xs text-muted-foreground">{subtitle}</div>
      </div>
      <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

function SessionPills({ assistants, shells }: { assistants: number; shells: number }) {
  if (!assistants && !shells) return null;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {assistants > 0 && (
        <span className="inline-flex items-center gap-0.5 rounded-full bg-ai-soft px-1.5 py-0.5 text-[10px] font-semibold text-ai">
          <Bot className="size-2.5" />
          {assistants}
        </span>
      )}
      {shells > 0 && (
        <span className="inline-flex items-center gap-0.5 rounded-full bg-success-soft px-1.5 py-0.5 text-[10px] font-semibold text-success">
          <Terminal className="size-2.5" />
          {shells}
        </span>
      )}
    </span>
  );
}

export default function ProjectsScreen() {
  const actions = useBarActions();
  const status = useConnectionStore((s) => s.status);
  const reconnecting = useConnectionStore((s) => s.reconnecting);
  const error = useConnectionStore((s) => s.error);
  const desktopName = useConnectionStore((s) => s.desktopDeviceName);
  const hasPortal = useConnectionStore((s) => !!s.activePortalId);
  const needsPairing = useConnectionStore((s) => s.needsPairing);
  const projects = useConnectionStore((s) => s.availableProjects);
  const openProjects = useConnectionStore((s) => s.openProjects);
  const activeProject = useConnectionStore((s) => s.activeProject);
  const remoteTerminals = useConnectionStore((s) => s.remoteTerminals);
  const loaded = useConnectionStore((s) => s.hasReceivedInitialStatus);
  const { openProject, closeProject, selectProjectByPath, requestStatus, invoke } = useConnectionStore.getState();
  const openSheet = useUiStore((s) => s.openSheet);
  const setTab = useUiStore((s) => s.setTab);

  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [showClone, setShowClone] = useState(false);
  const [cloneUrl, setCloneUrl] = useState("");
  const [clonePath, setClonePath] = useState("");
  const [cloning, setCloning] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createPath, setCreatePath] = useState<string>();
  const [creating, setCreating] = useState(false);

  const connected = status === "connected";
  useEffect(() => {
    if (!showCreate || !connected) return;
    let current = true;
    invoke<string>("get_default_clone_path").then((path) => {
      if (current) setCreatePath(typed => typed ?? path);
    }).catch(() => {}); // The parent can still be entered manually.
    return () => { current = false; };
  }, [showCreate, connected, invoke]);

  const openCreate = () => {
    setCreatePath(undefined);
    setShowCreate(true);
  };
  const sorted = useMemo(
    () =>
      [...projects].sort(
        (a, b) => new Date(b.lastOpened || 0).getTime() - new Date(a.lastOpened || 0).getTime()
      ),
    [projects]
  );

  const sessionCounts = useMemo(() => {
    const map = new Map<string, { assistants: number; shells: number }>();
    if (!remoteTerminals.length) return map;
    for (const project of projects) {
      let assistants = 0;
      let shells = 0;
      for (const term of remoteTerminals) {
        if (!belongsToProject(term, project, projects)) continue;
        if (term.type === "assistant") assistants++;
        else shells++;
      }
      if (assistants || shells) map.set(project.id, { assistants, shells });
    }
    return map;
  }, [projects, remoteTerminals]);

  const normalizedQuery = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!normalizedQuery) return sorted;
    return sorted.filter(
      (p) =>
        p.name.toLowerCase().includes(normalizedQuery) ||
        p.path.toLowerCase().includes(normalizedQuery)
    );
  }, [sorted, normalizedQuery]);

  useEffect(() => {
    if (connected) requestStatus();
  }, [connected, requestStatus]);

  // The desktop answers a status request with a status update; wait for it,
  // but not for ever.
  const refresh = useCallback(async () => {
    if (!connected) return;
    setRefreshing(true);
    requestStatus();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, 4000);
      const stop = remote.onMessage((message) => {
        if (message.type === "status_update") done();
      });
      function done() {
        clearTimeout(timer);
        stop();
        resolve();
      }
    });
    setRefreshing(false);
  }, [connected, requestStatus]);

  const open = (project: DesktopProject) => {
    const conn = useConnectionStore.getState();
    openProject(project);
    haptics.impact("light");
    const nextTab = resolveProjectTab(project, conn.remoteTerminals, conn.availableProjects);
    setTab(nextTab, project.id);
  };

  const closeOpenProject = (projectId: string) => {
    closeProject(projectId);
    useUiStore.getState().forgetProjectTab(projectId);
    haptics.impact("light");
  };

  // Open a repo that was just cloned or created. The desktop registers it as a
  // project before answering, but our list hasn't caught up; look it up by path.
  const openNewRepo = async (repoPath: string) => {
    try {
      const project = await selectProjectByPath(repoPath);
      if (project) {
        const conn = useConnectionStore.getState();
        const nextTab = resolveProjectTab(project, conn.remoteTerminals, conn.availableProjects);
        return setTab(nextTab, project.id);
      }
      showAlert(
        "Repository ready",
        "The repository was created but couldn't be opened automatically. Select it from Recent Projects."
      );
    } catch {
      // Fall through to a plain refresh.
    }
    requestStatus();
  };

  const clone = async () => {
    if (!cloneUrl.trim() || !clonePath.trim() || cloning) return;
    setCloning(true);
    try {
      const result = await invoke<string>("clone_repo", { url: cloneUrl.trim(), path: clonePath.trim() });
      haptics.notify("success");
      setCloneUrl("");
      setClonePath("");
      setShowClone(false);
      await openNewRepo(result);
    } catch (err) {
      haptics.notify("error");
      showAlert("Clone Failed", errorText(err, "Failed to clone repository"));
    } finally {
      setCloning(false);
    }
  };

  const create = async () => {
    if (!createName.trim() || !createPath?.trim() || creating) return;
    const fullPath = `${createPath.trim().replace(/\/+$/, "")}/${createName.trim()}`;
    setCreating(true);
    try {
      const path = await invoke<string | null>("init_repo", { path: fullPath });
      haptics.notify("success");
      setCreateName("");
      setCreatePath("");
      setShowCreate(false);
      await openNewRepo(path ?? fullPath);
    } catch (err) {
      haptics.notify("error");
      showAlert("Create Failed", errorText(err, "Failed to create repository"));
    } finally {
      setCreating(false);
    }
  };

  const showCompactHeader = connected && sorted.length > 0;

  return (
    <>
      <TopBar {...actions} title="Projects" />
      <RefreshScroll onRefresh={refresh}>
        <div className="m-content px-5">
          {showCompactHeader ? (
            <div className="pb-4 pt-3">
              <div className="flex items-end justify-between gap-3">
                <div className="min-w-0">
                  <h1 className="text-[28px] font-bold tracking-tight text-foreground">Projects</h1>
                  {desktopName && (
                    <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Monitor className="size-3.5 shrink-0 text-success" />
                      <span className="truncate">{desktopName}</span>
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowClone(true)}
                    className="m-pressable inline-flex h-9 items-center gap-1.5 rounded-full bg-card px-3.5 text-[13px] font-medium text-foreground shadow-sm ring-1 ring-border/80"
                  >
                    <Download className="size-3.5 text-primary" />
                    Clone
                  </button>
                  <button
                    type="button"
                    onClick={openCreate}
                    className="m-pressable inline-flex h-9 items-center gap-1.5 rounded-full bg-primary px-3.5 text-[13px] font-medium text-primary-foreground shadow-sm"
                  >
                    <Plus className="size-4" />
                    New
                  </button>
                </div>
              </div>

              {sorted.length > 5 && (
                <div className="relative mt-3.5">
                  <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search projects"
                    aria-label="Search projects"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    className="h-10 w-full rounded-xl bg-card pl-10 pr-9 text-foreground shadow-sm ring-1 ring-border/70 outline-none placeholder:text-muted-foreground focus:ring-primary"
                  />
                  {query && (
                    <button
                      type="button"
                      aria-label="Clear search"
                      onClick={() => setQuery("")}
                      className="m-pressable absolute right-1 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground"
                    >
                      <X className="size-4" />
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col items-center py-8">
              <img src="/orca-icon.png" alt="" className="mb-4 size-16 rounded-2xl shadow-md" />
              <h1 className="text-xl font-semibold text-foreground">Welcome to Tailtop</h1>
              <p className="mt-1.5 text-sm text-muted-foreground">Think in changes, not commands.</p>
            </div>
          )}

          {!connected && (
            <div className="flex flex-col items-center py-4 text-center">
              {status === "connecting" || status === "pairing" || reconnecting ? (
                <ReconnectingView desktopName={desktopName} compact />
              ) : (
                <>
                  <p className="mb-4 max-w-sm text-muted-foreground">
                    {needsPairing
                      ? `${desktopName || "Your desktop"} no longer recognises this phone. Pair with it again to carry on.`
                      : hasPortal
                        ? `Can't reach ${desktopName || "your desktop"} right now.`
                        : "Connect to your desktop to access your projects."}
                  </p>
                  {hasPortal && !needsPairing && error && (
                    <p className="selectable mb-4 text-xs text-destructive">{error}</p>
                  )}
                  <div className="flex gap-3">
                    {hasPortal && !needsPairing && (
                      <MButton variant="outline" onClick={() => useConnectionStore.getState().connect()}>
                        Try Again
                      </MButton>
                    )}
                    <MButton onClick={() => openSheet("connect")}>
                      {needsPairing ? "Pair Again" : hasPortal ? "Desktops" : "Connect Desktop"}
                    </MButton>
                  </div>
                </>
              )}
            </div>
          )}

          {connected && !showCompactHeader && (
            <div className="mb-8 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <QuickAction
                icon={Download}
                title="Clone repository"
                subtitle="Clone from GitHub, GitLab, or any URL"
                onPress={() => setShowClone(true)}
              />
              <QuickAction
                icon={Plus}
                title="Create new repository"
                subtitle="Initialize a new git repository on your desktop"
                onPress={openCreate}
              />
            </div>
          )}

          {connected && openProjects.length > 0 && !normalizedQuery && (
            <section className="mb-5">
              <SectionLabel className="mb-2">Open Projects ({openProjects.length})</SectionLabel>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {openProjects.map((project) => {
                  const isCurrent = project.id === activeProject?.id;
                  const counts = sessionCounts.get(project.id);
                  return (
                    <div
                      key={project.id}
                      className={cn(
                        "flex min-w-0 items-center rounded-2xl bg-card shadow-sm ring-1 transition-colors",
                        isCurrent ? "ring-primary/70 bg-primary/[0.06]" : "ring-border/70"
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => open(project)}
                        className="m-pressable flex min-w-0 flex-1 items-center gap-3 py-3 pl-3.5 pr-1 text-left"
                      >
                        <div
                          className={cn(
                            "flex size-9 shrink-0 items-center justify-center rounded-xl",
                            isCurrent ? "bg-primary text-primary-foreground" : "bg-primary/12 text-primary"
                          )}
                        >
                          <FolderGit2 className="size-[18px]" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-semibold text-foreground">{project.name}</span>
                            {counts && <SessionPills assistants={counts.assistants} shells={counts.shells} />}
                          </div>
                          <div className="truncate font-mono text-[11px] text-muted-foreground">{project.path}</div>
                        </div>
                      </button>
                      <button
                        type="button"
                        aria-label={`Close ${project.name}`}
                        onClick={() => closeOpenProject(project.id)}
                        className="m-pressable flex size-10 shrink-0 items-center justify-center text-muted-foreground"
                      >
                        <X className="size-4" />
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {connected && sorted.length > 0 && (
            <section>
              <div className="mb-2 flex items-center justify-between">
                <SectionLabel>
                  {normalizedQuery ? `Matches (${filtered.length})` : "Recent Projects"}
                </SectionLabel>
                {/* Pulling down refreshes where the system rubber-bands; elsewhere, this. */}
                {!isIOS && (
                  <button
                    onClick={refresh}
                    aria-label="Refresh projects"
                    className="m-pressable -mr-2 flex size-9 items-center justify-center text-muted-foreground"
                  >
                    <RefreshCw className={refreshing ? "size-4 animate-spin" : "size-4"} />
                  </button>
                )}
              </div>
              {filtered.length === 0 ? (
                <p className="rounded-2xl bg-card px-4 py-8 text-center text-sm text-muted-foreground ring-1 ring-border/70">
                  No projects match "{query.trim()}".
                </p>
              ) : (
                <div className="overflow-hidden rounded-2xl bg-card shadow-sm ring-1 ring-border/70">
                  <div className="grid grid-cols-1 divide-y divide-border/70 sm:grid-cols-2 sm:divide-y-0">
                    {filtered.map((project, index) => {
                      const isCurrent = project.id === activeProject?.id;
                      const counts = sessionCounts.get(project.id);
                      return (
                        <button
                          key={project.id}
                          onClick={() => open(project)}
                          className={cn(
                            "m-pressable flex w-full min-w-0 items-center gap-3 px-3.5 py-3 text-left sm:border-b sm:border-border/60",
                            index % 2 === 0 && "sm:border-r",
                            isCurrent && "bg-primary/[0.08]"
                          )}
                        >
                          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                            <FolderGit2 className="size-4" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-sm font-medium text-foreground">{project.name}</span>
                              {counts && <SessionPills assistants={counts.assistants} shells={counts.shells} />}
                            </div>
                            <div className="truncate font-mono text-[11px] text-muted-foreground">{project.path}</div>
                          </div>
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {relativeTime(project.lastOpened)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>
          )}

          {connected && loaded && sorted.length === 0 && (
            <p className="py-4 text-center text-sm text-muted-foreground">
              No projects yet. Clone a repository or open one in Tailtop on your desktop.
            </p>
          )}
          {connected && !loaded && (
            <div className="flex justify-center py-6">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          )}
        </div>
      </RefreshScroll>

      <Sheet open={showClone} onClose={() => setShowClone(false)} title="Clone Repository" dismissable={!cloning} icon={<Download className="size-5 text-primary" />}>
        <form
          className="space-y-4 pt-2"
          onSubmit={(e) => {
            e.preventDefault();
            clone();
          }}
        >
          <Field label="Repository URL">
            <TextInput placeholder="https://github.com/user/repo.git" value={cloneUrl} onChange={(e) => setCloneUrl(e.target.value)} inputMode="url" />
          </Field>
          <Field label="Destination Path" hint="Path on your desktop where the repo will be cloned">
            <TextInput placeholder="~/Projects/repo-name" value={clonePath} onChange={(e) => setClonePath(e.target.value)} enterKeyHint="done" />
          </Field>
          <div className="flex gap-3 pt-2">
            <MButton type="button" variant="outline" className="flex-1" onClick={() => setShowClone(false)} disabled={cloning}>
              Cancel
            </MButton>
            <MButton type="submit" className="flex-1" loading={cloning} disabled={!cloneUrl.trim() || !clonePath.trim()}>
              {cloning ? "Cloning..." : "Clone"}
            </MButton>
          </div>
        </form>
      </Sheet>

      <Sheet open={showCreate} onClose={() => setShowCreate(false)} title="Create Repository" dismissable={!creating} icon={<Plus className="size-5 text-primary" />}>
        <form
          className="space-y-4 pt-2"
          onSubmit={(e) => {
            e.preventDefault();
            create();
          }}
        >
          <Field label="Repository Name">
            <TextInput placeholder="my-new-project" value={createName} onChange={(e) => setCreateName(e.target.value)} />
          </Field>
          <Field label="Parent Directory" hint="Directory on your desktop to create the repo in">
            <TextInput placeholder="~/Projects" value={createPath ?? ""} onChange={(e) => setCreatePath(e.target.value)} enterKeyHint="done" />
          </Field>
          <div className="flex gap-3 pt-2">
            <MButton type="button" variant="outline" className="flex-1" onClick={() => setShowCreate(false)} disabled={creating}>
              Cancel
            </MButton>
            <MButton type="submit" className="flex-1" loading={creating} disabled={!createName.trim() || !createPath?.trim()}>
              {creating ? "Creating..." : "Create"}
            </MButton>
          </div>
        </form>
      </Sheet>
    </>
  );
}
