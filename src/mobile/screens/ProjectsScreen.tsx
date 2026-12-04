import { useCallback, useEffect, useState } from "react";
import { ArrowRight, Download, FolderGit2, Loader2, Plus, RefreshCw } from "lucide-react";
import { useConnectionStore, type DesktopProject } from "../stores/connectionStore";
import { showAlert, useUiStore } from "../stores/uiStore";
import { haptics, isIOS, relativeTime } from "../lib/platform";
import { remote } from "../lib/remote";
import { RefreshScroll } from "../components/RefreshScroll";
import { useBarActions } from "../components/common";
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
      className="m-pressable flex w-full items-center gap-4 rounded-xl border border-border bg-card p-4 text-left"
    >
      <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <Icon className="size-5" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-foreground">{title}</div>
        <div className="text-xs text-muted-foreground">{subtitle}</div>
      </div>
      <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

export default function ProjectsScreen() {
  const actions = useBarActions();
  const status = useConnectionStore((s) => s.status);
  const error = useConnectionStore((s) => s.error);
  const desktopName = useConnectionStore((s) => s.desktopDeviceName);
  const hasPortal = useConnectionStore((s) => !!s.activePortalId);
  const needsPairing = useConnectionStore((s) => s.needsPairing);
  const projects = useConnectionStore((s) => s.availableProjects);
  const activeProject = useConnectionStore((s) => s.activeProject);
  const loaded = useConnectionStore((s) => s.hasReceivedInitialStatus);
  const { selectProject, selectProjectByPath, requestStatus, invoke } = useConnectionStore.getState();
  const openSheet = useUiStore((s) => s.openSheet);
  const setTab = useUiStore((s) => s.setTab);

  const [refreshing, setRefreshing] = useState(false);
  const [showClone, setShowClone] = useState(false);
  const [cloneUrl, setCloneUrl] = useState("");
  const [clonePath, setClonePath] = useState("");
  const [cloning, setCloning] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createPath, setCreatePath] = useState("");
  const [creating, setCreating] = useState(false);

  const connected = status === "connected";
  const sorted = [...projects].sort(
    (a, b) => new Date(b.lastOpened || 0).getTime() - new Date(a.lastOpened || 0).getTime()
  );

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
    selectProject(project.id);
    haptics.impact("light");
    setTab("git");
  };

  // Open a repo that was just cloned or created. The desktop registers it as a
  // project before answering, but our list hasn't caught up; look it up by path.
  const openNewRepo = async (repoPath: string) => {
    try {
      const project = await selectProjectByPath(repoPath);
      if (project) return setTab("git");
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
    setCloning(true);
    try {
      const result = await invoke<string>("clone_repo", { url: cloneUrl.trim(), path: clonePath.trim() });
      haptics.notify("success");
      setCloneUrl("");
      setClonePath("");
      setShowClone(false);
      showAlert("Success", `Repository cloned to ${result}`, [{ text: "OK", onPress: () => openNewRepo(result) }]);
    } catch (err) {
      haptics.notify("error");
      showAlert("Clone Failed", errorText(err, "Failed to clone repository"));
    } finally {
      setCloning(false);
    }
  };

  const create = async () => {
    const fullPath = `${createPath.trim().replace(/\/+$/, "")}/${createName.trim()}`;
    setCreating(true);
    try {
      await invoke("create_directory", { path: fullPath });
      await invoke("init_repo", { path: fullPath });
      haptics.notify("success");
      setCreateName("");
      setCreatePath("");
      setShowCreate(false);
      showAlert("Success", `Repository created at ${fullPath}`, [{ text: "OK", onPress: () => openNewRepo(fullPath) }]);
    } catch (err) {
      haptics.notify("error");
      showAlert("Create Failed", errorText(err, "Failed to create repository"));
    } finally {
      setCreating(false);
    }
  };

  return (
    <>
      <TopBar {...actions} title="Orca" />
      <RefreshScroll onRefresh={refresh}>
        <div className="m-content px-6">
          <div className="flex flex-col items-center py-8">
            <img src="/orca-icon.png" alt="" className="mb-4 size-16 rounded-2xl" />
            <h1 className="text-xl font-semibold text-foreground">Welcome to Orca</h1>
            <p className="mt-2 text-sm text-muted-foreground">Think in changes, not commands.</p>
          </div>

          {!connected && (
            <div className="flex flex-col items-center py-8 text-center">
              {status === "connecting" || status === "pairing" ? (
                <>
                  <Loader2 className="mb-3 size-6 animate-spin text-muted-foreground" />
                  <p className="text-muted-foreground">Connecting to {desktopName || "your desktop"}...</p>
                </>
              ) : (
                <>
                  <p className="mb-4 text-muted-foreground">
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

          {connected && (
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
                onPress={() => setShowCreate(true)}
              />
            </div>
          )}

          {connected && sorted.length > 0 && (
            <div>
              <div className="mb-2 flex items-center justify-between">
                <SectionLabel>Recent Projects</SectionLabel>
                {/* Pulling down refreshes where the system rubber-bands; elsewhere, this. */}
                {!isIOS && (
                  <button onClick={refresh} aria-label="Refresh projects" className="m-pressable -mr-2 flex size-9 items-center justify-center text-muted-foreground">
                    <RefreshCw className={refreshing ? "size-4 animate-spin" : "size-4"} />
                  </button>
                )}
              </div>
              <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                {sorted.map((project) => (
                  <button
                    key={project.id}
                    onClick={() => open(project)}
                    className={`m-pressable flex w-full min-w-0 items-center gap-3 rounded-lg px-3 py-3 text-left ${
                      project.id === activeProject?.id ? "bg-primary/10" : ""
                    }`}
                  >
                    <FolderGit2 className="size-4 shrink-0 text-primary" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-foreground">{project.name}</div>
                      <div className="truncate font-mono text-[11px] text-muted-foreground">{project.path}</div>
                    </div>
                    <span className="shrink-0 text-[11px] text-muted-foreground">{relativeTime(project.lastOpened)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {connected && loaded && sorted.length === 0 && (
            <p className="py-4 text-center text-sm text-muted-foreground">
              No projects yet. Clone a repository or open one in Orca on your desktop.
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
        <div className="space-y-4 pt-2">
          <Field label="Repository URL">
            <TextInput placeholder="https://github.com/user/repo.git" value={cloneUrl} onChange={(e) => setCloneUrl(e.target.value)} inputMode="url" />
          </Field>
          <Field label="Destination Path" hint="Path on your desktop where the repo will be cloned">
            <TextInput placeholder="~/Projects/repo-name" value={clonePath} onChange={(e) => setClonePath(e.target.value)} />
          </Field>
          <div className="flex gap-3 pt-2">
            <MButton variant="outline" className="flex-1" onClick={() => setShowClone(false)} disabled={cloning}>
              Cancel
            </MButton>
            <MButton className="flex-1" onClick={clone} loading={cloning} disabled={!cloneUrl.trim() || !clonePath.trim()}>
              {cloning ? "Cloning..." : "Clone"}
            </MButton>
          </div>
        </div>
      </Sheet>

      <Sheet open={showCreate} onClose={() => setShowCreate(false)} title="Create Repository" dismissable={!creating} icon={<Plus className="size-5 text-primary" />}>
        <div className="space-y-4 pt-2">
          <Field label="Repository Name">
            <TextInput placeholder="my-new-project" value={createName} onChange={(e) => setCreateName(e.target.value)} />
          </Field>
          <Field label="Parent Directory" hint="Directory on your desktop to create the repo in">
            <TextInput placeholder="~/Projects" value={createPath} onChange={(e) => setCreatePath(e.target.value)} />
          </Field>
          <div className="flex gap-3 pt-2">
            <MButton variant="outline" className="flex-1" onClick={() => setShowCreate(false)} disabled={creating}>
              Cancel
            </MButton>
            <MButton className="flex-1" onClick={create} loading={creating} disabled={!createName.trim() || !createPath.trim()}>
              {creating ? "Creating..." : "Create"}
            </MButton>
          </div>
        </div>
      </Sheet>
    </>
  );
}
