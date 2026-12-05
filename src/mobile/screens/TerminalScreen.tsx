// The Terminal tab: shells running on the desktop, driven from the phone.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  CornerDownLeft,
  Eraser,
  History,
  ImagePlus,
  Loader2,
  Plus,
  Send,
  Sparkles,
  Terminal,
  TextSelect,
  Wand2,
  X,
} from "lucide-react";
import { belongsToProject, type TerminalSession } from "@/lib/terminalSessions";
import { cn } from "@/lib/utils";
import RemoteXterm, { type RemoteXtermHandle } from "../components/RemoteXterm";
import { ProjectBar, ProjectGate } from "../components/common";
import { ScrollableTabStrip, TabManageSheets, useSortableTabs } from "../components/SortableTabs";
import { EmptyState, IconButton, MButton, SectionLabel } from "../components/ui";
import { haptics, keyTap } from "../lib/platform";
import { formatPathForTerminal, prepareImageFile, uploadImageToDesktop } from "../lib/sendImage";
import { useConnectionStore } from "../stores/connectionStore";
import { useTerminalStore } from "../stores/terminalStore";
import { applyTabOrder, showAlert, useUiStore } from "../stores/uiStore";

// What the desktop's scan_project_context returns; passed back to ai_shell_command as is.
type ProjectContext = Record<string, unknown>;

interface NltResponse {
  command: string;
  explanation?: string | null;
}

const HISTORY_LIMIT = 50;

// Bracketed paste, so a TUI takes the text as input rather than as keystrokes, then Enter.
const asCommand = (text: string) => `\x1b[200~${text}\x1b[201~\r`;

const errorText = (err: unknown, fallback: string) =>
  err instanceof Error && err.message ? err.message : typeof err === "string" && err ? err : fallback;

// Buttons must not take focus from the field or the terminal, or the keyboard drops.

export default function TerminalScreen({ active = true }: { active?: boolean }) {
  const status = useConnectionStore((s) => s.status);
  const activeProject = useConnectionStore((s) => s.activeProject);
  const projects = useConnectionStore((s) => s.availableProjects);
  const remoteTerminals = useConnectionStore((s) => s.remoteTerminals);
  const invoke = useConnectionStore((s) => s.invoke);

  const ready = useConnectionStore((s) => s.hasReceivedInitialStatus);
  const [activeTerminalByProject, setActiveTerminalByProject] = useState<Record<string, string>>({});
  const spawnTerminal = useTerminalStore((s) => s.spawnTerminal);
  const killTerminal = useTerminalStore((s) => s.killTerminal);
  const sendInput = useTerminalStore((s) => s.sendInput);

  const [input, setInput] = useState("");
  const [commandHistory, setCommandHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [spawning, setSpawning] = useState(false);

  // Smart Shell: describe a command in words, the desktop's AI writes it.
  const [showNLT, setShowNLT] = useState(false);
  const [aiInput, setAiInput] = useState("");
  const [generated, setGenerated] = useState<NltResponse | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [projectContext, setProjectContext] = useState<ProjectContext | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const terminalRef = useRef<RemoteXtermHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [sendingImage, setSendingImage] = useState(false);
  const autoLaunchedProjects = useRef<Set<string>>(new Set());
  const focusOnReturn = useRef<"input" | "terminal" | null>(null);

  const isConnected = status === "connected";
  const projectId = activeProject?.id || "";
  const projectPath = activeProject?.path || "";
  const orderKey = `${projectId}:shell`;
  const savedOrder = useUiStore((s) => s.tabOrderByKey[orderKey]);

  const [menuTab, setMenuTab] = useState<TerminalSession | null>(null);
  const [renameTab, setRenameTab] = useState<TerminalSession | null>(null);

  // Assistant terminals belong to the Assistant tab.
  const shellTerminals = useMemo(() => {
    const raw = remoteTerminals.filter(
      (t) => t.type === "shell" && activeProject && belongsToProject(t, activeProject, projects)
    );
    return applyTabOrder(raw, savedOrder);
  }, [remoteTerminals, activeProject, projects, savedOrder]);
  const activeTerminalId = projectId ? activeTerminalByProject[projectId] : undefined;
  const currentTerminal =
    shellTerminals.find((t) => t.id === activeTerminalId) ?? shellTerminals[0];
  const currentId = currentTerminal?.id ?? null;

  const handleSelect = (terminalId: string) => {
    if (terminalId === currentId || !projectId) return;
    setActiveTerminalByProject((prev) => ({ ...prev, [projectId]: terminalId }));
    haptics.selection();
  };

  const sortableVertical = useSortableTabs({
    orderKey,
    items: shellTerminals,
    axis: "y",
    onSelect: handleSelect,
    onLongPress: (tab) => setMenuTab(tab),
    onDoubleTap: (tab) => setRenameTab(tab),
  });

  const sortableHorizontal = useSortableTabs({
    orderKey,
    items: shellTerminals,
    axis: "x",
    onSelect: handleSelect,
    onLongPress: (tab) => setMenuTab(tab),
    onDoubleTap: (tab) => setRenameTab(tab),
  });

  // Reset Smart Shell draft when switching projects.
  useEffect(() => {
    setShowNLT(false);
    setGenerated(null);
    setAiInput("");
  }, [projectId]);

  const openShell = useCallback(async () => {
    const project = useConnectionStore.getState().activeProject;
    if (!project) return false;
    setSpawning(true);
    try {
      const id = await spawnTerminal(project.path);
      setActiveTerminalByProject((prev) => ({ ...prev, [project.id]: id }));
      return true;
    } catch (err) {
      showAlert("Error", errorText(err, "Failed to start a terminal"));
      return false;
    } finally {
      setSpawning(false);
    }
  }, [spawnTerminal]);

  // Open a shell the first time a project's Terminal tab is shown with no running shells.
  const shellCount = shellTerminals.length;
  useEffect(() => {
    if (!active || !ready || !projectId || !projectPath || !isConnected) return;
    if (autoLaunchedProjects.current.has(projectId)) return;
    autoLaunchedProjects.current.add(projectId);
    if (shellCount === 0) openShell();
  }, [active, ready, projectId, projectPath, isConnected, shellCount, openShell]);

  // Leaving the tab drops the keyboard; coming back restores what was focused.
  useEffect(() => {
    if (active) {
      const target = focusOnReturn.current;
      focusOnReturn.current = null;
      if (target === "input") inputRef.current?.focus();
      else if (target === "terminal" && currentId) terminalRef.current?.focus();
      useConnectionStore.getState().requestStatus();
      return;
    }
    const focused = document.activeElement as HTMLElement | null;
    if (focused && rootRef.current?.contains(focused)) {
      focusOnReturn.current = focused === inputRef.current ? "input" : focused.closest(".xterm") ? "terminal" : null;
      focused.blur();
    }
    // Only the change of `active` matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // Project context for Smart Shell.
  useEffect(() => {
    if (!projectPath || !isConnected) return;
    let stale = false;
    setProjectContext(null);
    invoke<ProjectContext>("scan_project_context", { cwd: projectPath, forceRefresh: false })
      .then((context) => {
        if (!stale) setProjectContext(context);
      })
      .catch((err) => console.error("Failed to scan project context:", err));
    return () => {
      stale = true;
    };
  }, [projectPath, isConnected, invoke]);

  const handleNewTerminal = async () => {
    if (spawning) return;
    if (await openShell()) haptics.impact("light");
  };

  const handleCloseTerminal = async (id: string) => {
    haptics.impact("medium");
    try {
      await killTerminal(id);
    } catch (err) {
      showAlert("Could not close terminal", String(err));
    }
  };

  const handleSend = () => {
    if (!currentId || !input.trim()) return;
    setCommandHistory((prev) => [...prev.slice(-HISTORY_LIMIT), input]);
    setHistoryIndex(-1);
    sendInput(currentId, asCommand(input));
    setInput("");
    haptics.impact("light");
  };

  const handleHistoryUp = () => {
    if (commandHistory.length === 0) return;
    const index = historyIndex === -1 ? commandHistory.length - 1 : Math.max(0, historyIndex - 1);
    setHistoryIndex(index);
    setInput(commandHistory[index]);
  };

  const handleHistoryDown = () => {
    if (historyIndex === -1) return;
    const index = historyIndex + 1;
    if (index >= commandHistory.length) {
      setHistoryIndex(-1);
      setInput("");
    } else {
      setHistoryIndex(index);
      setInput(commandHistory[index]);
    }
  };

  const handleNewLine = () => {
    if (!currentId) return;
    if (terminalRef.current) terminalRef.current.send("\r");
    else sendInput(currentId, "\r");
    haptics.impact("light");
  };

  const handleClear = () => {
    if (!currentId) return;
    terminalRef.current?.clear();
    useTerminalStore.getState().clearOutput(currentId);
    haptics.impact("light");
  };

  const handleImagePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !currentId || sendingImage) return;
    setSendingImage(true);
    try {
      const prepared = await prepareImageFile(file);
      const desktopPath = await uploadImageToDesktop(prepared);
      const formatted = formatPathForTerminal(desktopPath);
      if (terminalRef.current) terminalRef.current.paste(formatted);
      else sendInput(currentId, formatted);
      haptics.notify("success");
    } catch (err) {
      showAlert("Send Image", err instanceof Error ? err.message : String(err));
    } finally {
      setSendingImage(false);
    }
  };

  const handleGenerateCommand = async () => {
    const request = aiInput.trim();
    if (!request || isGenerating) return;
    setIsGenerating(true);
    setGenerated(null);
    try {
      let context = projectContext;
      if (!context) {
        context = await invoke<ProjectContext>("scan_project_context", { cwd: projectPath, forceRefresh: false });
        setProjectContext(context);
      }
      // The desktop adds its own AI provider, model and key.
      const result = await invoke<NltResponse>("ai_shell_command", {
        request,
        context,
        cwd: currentTerminal?.cwd || projectPath,
        requestId: crypto.randomUUID(),
      });
      setGenerated(result);
      haptics.notify("success");
    } catch (err) {
      showAlert("Error", errorText(err, "Failed to generate command"));
    } finally {
      setIsGenerating(false);
    }
  };

  const handleRunGeneratedCommand = () => {
    if (!generated?.command || !currentId) return;
    sendInput(currentId, asCommand(generated.command));
    haptics.impact("medium");
    setAiInput("");
    setGenerated(null);
    setShowNLT(false);
  };

  if (!isConnected || !activeProject) {
    return (
      <>
        <ProjectBar />
        <ProjectGate what="the terminal" />
      </>
    );
  }

  return (
    <>
      <ProjectBar />
      <div ref={rootRef} className="m-bottom-inset flex min-h-0 flex-1 flex-col border-t border-border/70 md:flex-row">
        {/* Wide displays: the terminal list is a permanent column. */}
        <aside className="hidden w-60 shrink-0 flex-col border-r border-border/80 bg-card/70 md:flex lg:w-68">
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
            <SectionLabel className="mb-2">Terminals ({shellTerminals.length})</SectionLabel>
            <div className="flex flex-col gap-1">
              {shellTerminals.map((terminal) => {
                const selected = terminal.id === currentId;
                const dragging = sortableVertical.draggingId === terminal.id;
                return (
                  <div
                    key={terminal.id}
                    ref={sortableVertical.registerRef(terminal.id)}
                    style={sortableVertical.getDragStyle(terminal.id)}
                    {...sortableVertical.getItemProps(terminal)}
                    aria-current={selected}
                    className={cn(
                      "flex select-none items-center rounded-xl border transition-shadow",
                      dragging
                        ? "border-primary bg-card shadow-lg"
                        : selected
                          ? "border-primary/40 bg-primary/12"
                          : "border-transparent bg-transparent"
                    )}
                  >
                    <div className="flex min-h-11 min-w-0 flex-1 items-center gap-2 py-1.5 pl-2.5 text-left">
                      <Terminal
                        className={cn("size-4 shrink-0", selected ? "text-primary" : "text-muted-foreground")}
                      />
                      <span className="min-w-0 flex-1">
                        <span
                          className={cn("block truncate text-sm font-medium", selected ? "text-foreground" : "text-muted-foreground")}
                        >
                          {terminal.title}
                        </span>
                        <span className="block truncate font-mono text-[11px] text-muted-foreground">
                          {terminal.cwd.split("/").slice(-2).join("/")}
                        </span>
                      </span>
                    </div>
                    <button
                      type="button"
                      data-tab-close
                      className="m-pressable flex size-10 shrink-0 items-center justify-center text-muted-foreground"
                      aria-label={`Close ${terminal.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCloseTerminal(terminal.id);
                      }}
                    >
                      <X className="size-4" />
                    </button>
                  </div>
                );
              })}
            </div>
            <MButton
              variant="outline"
              size="sm"
              className="mt-2.5 w-full"
              icon={<Plus className="size-4" />}
              loading={spawning}
              onClick={handleNewTerminal}
            >
              New Shell
            </MButton>
          </div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Narrow displays: tabs + new shell button. Wide: only shown when a terminal is open. */}
          <div
            className={cn(
              "flex shrink-0 items-center border-b border-border/80 bg-card/50 py-0.5 pl-2 pr-1",
              !currentTerminal && "md:hidden"
            )}
          >
            <ScrollableTabStrip
              watchKey={shellTerminals.map((t) => `${t.id}:${t.title}`).join("|")}
              className="md:hidden"
            >
              {shellTerminals.map((terminal) => {
                const selected = terminal.id === currentId;
                const dragging = sortableHorizontal.draggingId === terminal.id;
                return (
                  <div
                    key={terminal.id}
                    ref={sortableHorizontal.registerRef(terminal.id)}
                    style={sortableHorizontal.getDragStyle(terminal.id)}
                    {...sortableHorizontal.getItemProps(terminal)}
                    aria-current={selected}
                    className={cn(
                      "flex h-9 shrink-0 select-none items-center rounded-xl border transition-shadow",
                      dragging
                        ? "border-primary bg-card shadow-lg"
                        : selected
                          ? "border-border bg-card shadow-sm"
                          : "border-transparent bg-transparent"
                    )}
                  >
                    <div className="flex h-full max-w-40 items-center gap-2 pl-3">
                      <Terminal
                        className={cn("size-3.5 shrink-0", selected ? "text-primary" : "text-muted-foreground")}
                      />
                      <span className={cn("truncate text-sm font-medium", selected ? "text-foreground" : "text-muted-foreground")}>
                        {terminal.title}
                      </span>
                    </div>
                    <button
                      type="button"
                      data-tab-close
                      className="m-pressable flex h-full w-8 shrink-0 items-center justify-center text-muted-foreground"
                      aria-label={`Close ${terminal.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCloseTerminal(terminal.id);
                      }}
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                );
              })}
            </ScrollableTabStrip>
            <div className="hidden min-w-0 flex-1 items-center gap-2 px-2 md:flex">
              {currentTerminal && (
                <>
                  <Terminal className="size-4 shrink-0 text-primary" />
                  <span className="shrink-0 text-sm font-semibold text-foreground">{currentTerminal.title}</span>
                  <span className="truncate font-mono text-xs text-muted-foreground">
                    {currentTerminal.cwd}
                  </span>
                </>
              )}
            </div>
            {currentTerminal && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={handleImagePicked}
                />
                <IconButton
                  icon={sendingImage ? Loader2 : ImagePlus}
                  label="Send image"
                  disabled={sendingImage}
                  className={cn("text-muted-foreground", sendingImage && "[&_svg]:animate-spin")}
                  onClick={() => {
                    haptics.selection();
                    fileInputRef.current?.click();
                  }}
                />
                <IconButton
                  icon={TextSelect}
                  label="Select and copy text"
                  className="text-muted-foreground"
                  {...keyTap(() => terminalRef.current?.openCopySheet())}
                />
                <IconButton icon={Eraser} label="Clear" className="text-muted-foreground" {...keyTap(handleClear)} />
              </>
            )}
            <IconButton icon={Plus} label="New Shell" className="md:hidden" disabled={spawning} onClick={handleNewTerminal} />
          </div>

          <div className="flex min-h-0 flex-1 flex-col">
            {currentId && (
              <RemoteXterm
                key={currentId}
                ref={terminalRef}
                terminalId={currentId}
                className="min-h-0 flex-1"
                keyBar
              />
            )}
            {shellTerminals.length === 0 &&
              (spawning ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3">
                  <Loader2 className="size-6 animate-spin text-primary" />
                  <p className="text-sm text-muted-foreground">Starting shell…</p>
                </div>
              ) : (
                <EmptyState icon={Terminal} title="Terminal ready" message={projectPath}>
                  <div className="flex flex-col items-stretch gap-2">
                    <MButton icon={<Plus className="size-4" />} onClick={handleNewTerminal}>
                      New Shell
                    </MButton>
                  </div>
                </EmptyState>
              ))}
          </div>

          {currentId && showNLT && (
            <div className="max-h-[55%] shrink-0 overflow-y-auto overscroll-contain border-t border-border bg-card p-3">
              <div className="mb-2 flex items-center gap-2">
                <Wand2 className="size-4 text-ai" />
                <span className="text-sm font-medium text-foreground">Natural Language Terminal</span>
              </div>
              <textarea
                className="block min-h-16 w-full resize-none rounded-xl border border-input bg-background p-3 text-foreground outline-none placeholder:text-muted-foreground focus:border-primary"
                placeholder="Describe what you want to do..."
                autoCorrect="on"
                spellCheck
                value={aiInput}
                onChange={(e) => setAiInput(e.target.value)}
                rows={2}
              />
              {generated && (
                <div className="mt-2 rounded-lg bg-secondary p-2">
                  <div className="text-xs text-muted-foreground">Command:</div>
                  <div className="selectable break-words font-mono text-sm text-foreground">$ {generated.command}</div>
                  {generated.explanation && (
                    <div className="mt-1 text-xs text-muted-foreground">{generated.explanation}</div>
                  )}
                </div>
              )}
              <div className="mt-2 flex gap-2">
                <MButton
                  variant="outline"
                  size="sm"
                  className="flex-1"
                  icon={<Sparkles className="size-3.5" />}
                  loading={isGenerating}
                  disabled={!aiInput.trim()}
                  onClick={handleGenerateCommand}
                >
                  Generate
                </MButton>
                {generated && (
                  <MButton size="sm" className="flex-1" disabled={!currentId} onClick={handleRunGeneratedCommand}>
                    Run
                  </MButton>
                )}
              </div>
            </div>
          )}

          {/* A friendlier way to type than the emulator: history and send on return. */}
          {currentId && (
            <form
              className="flex shrink-0 items-center border-t border-border bg-card pl-1 pr-1"
              onSubmit={(e) => {
                e.preventDefault();
                handleSend();
              }}
            >
              <button
                type="button"
                aria-label="Natural Language Terminal"
                aria-pressed={showNLT}
                {...keyTap(() => setShowNLT(!showNLT))}
                className={cn(
                  "m-pressable flex size-10 shrink-0 items-center justify-center rounded-lg text-primary",
                  showNLT && "bg-primary/15"
                )}
              >
                <Sparkles className="size-[18px]" />
              </button>
              <span className="ml-1 mr-2 font-mono text-primary">$</span>
              <input
                ref={inputRef}
                className="h-12 min-w-0 flex-1 bg-transparent font-mono text-foreground outline-none placeholder:text-muted-foreground"
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  setHistoryIndex(-1);
                }}
                onKeyDown={(e) => {
                  if (e.metaKey && e.key === "Backspace") {
                    e.preventDefault();
                    setInput("");
                    setHistoryIndex(-1);
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    handleHistoryUp();
                  } else if (e.key === "ArrowDown") {
                    e.preventDefault();
                    handleHistoryDown();
                  }
                }}
                placeholder="Enter command..."
                autoCapitalize="none"
                autoCorrect="on"
                autoComplete="off"
                spellCheck
                enterKeyHint="send"
              />
              {historyIndex !== -1 && (
                <button
                  type="button"
                  aria-label="Next command"
                  {...keyTap(handleHistoryDown)}
                  className="m-pressable flex h-11 w-9 shrink-0 items-center justify-center text-primary"
                >
                  <ArrowDown className="size-[18px]" />
                </button>
              )}
              {commandHistory.length > 0 && (
                <button
                  type="button"
                  aria-label="Previous command"
                  {...keyTap(handleHistoryUp)}
                  className="m-pressable flex h-11 w-9 shrink-0 items-center justify-center text-primary"
                >
                  <History className="size-[18px]" />
                </button>
              )}
              <button
                type="button"
                aria-label="Enter"
                {...keyTap(handleNewLine)}
                className="m-pressable flex h-11 w-9 shrink-0 items-center justify-center text-primary"
              >
                <CornerDownLeft className="size-[18px]" />
              </button>
              <button
                type="button"
                aria-label="Send"
                {...keyTap(handleSend)}
                disabled={!input.trim()}
                className={cn(
                  "m-pressable flex size-11 shrink-0 items-center justify-center",
                  input.trim() ? "text-primary" : "text-muted-foreground"
                )}
              >
                <Send className="size-[18px]" />
              </button>
            </form>
          )}
        </div>
      </div>

      <TabManageSheets
        orderKey={orderKey}
        items={shellTerminals}
        axis="y"
        menuTab={active ? menuTab : null}
        renameTab={active ? renameTab : null}
        onCloseMenu={() => setMenuTab(null)}
        onOpenRename={(tab) => setRenameTab(tab)}
        onCloseRename={() => setRenameTab(null)}
        onCloseTab={handleCloseTerminal}
      />
    </>
  );
}
