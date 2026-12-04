// The Terminal tab: shells running on the desktop, driven from the phone.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  CornerDownLeft,
  Eraser,
  History,
  Link,
  Loader2,
  Monitor,
  Plus,
  Send,
  Sparkles,
  Terminal as TerminalIcon,
  Wand2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import RemoteXterm, { type RemoteXtermHandle } from "../components/RemoteXterm";
import { ProjectBar, ProjectGate } from "../components/common";
import { EmptyState, IconButton, MButton, SectionLabel } from "../components/ui";
import { haptics } from "../lib/platform";
import { useConnectionStore, type RemoteTerminal } from "../stores/connectionStore";
import { useTerminalStore, type MobileTerminal } from "../stores/terminalStore";
import { showAlert } from "../stores/uiStore";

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
const keepFocus = (e: React.PointerEvent) => e.preventDefault();

export default function TerminalScreen({ active = true }: { active?: boolean }) {
  const status = useConnectionStore((s) => s.status);
  const activeProject = useConnectionStore((s) => s.activeProject);
  const remoteTerminals = useConnectionStore((s) => s.remoteTerminals);
  const invoke = useConnectionStore((s) => s.invoke);

  const terminals = useTerminalStore((s) => s.terminals);
  const activeTerminalId = useTerminalStore((s) => s.activeTerminalId);
  const spawnTerminal = useTerminalStore((s) => s.spawnTerminal);
  const killTerminal = useTerminalStore((s) => s.killTerminal);
  const setActiveTerminal = useTerminalStore((s) => s.setActiveTerminal);
  const sendInput = useTerminalStore((s) => s.sendInput);
  const attachRemoteTerminal = useTerminalStore((s) => s.attachRemoteTerminal);
  const detachRemoteTerminal = useTerminalStore((s) => s.detachRemoteTerminal);

  const [input, setInput] = useState("");
  const [commandHistory, setCommandHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [spawning, setSpawning] = useState(false);
  const [showRemoteTerminals, setShowRemoteTerminals] = useState(false);

  // Smart Shell: describe a command in words, the desktop's AI writes it.
  const [showNLT, setShowNLT] = useState(false);
  const [aiInput, setAiInput] = useState("");
  const [generated, setGenerated] = useState<NltResponse | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [projectContext, setProjectContext] = useState<ProjectContext | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const xterms = useRef(new Map<string, RemoteXtermHandle>());
  const autoLaunched = useRef(false);
  const focusOnReturn = useRef<"input" | "terminal" | null>(null);

  const isConnected = status === "connected";
  const projectPath = activeProject?.path || "";

  // Assistant terminals belong to the Assistant tab.
  const shellTerminals = terminals.filter((t) => t.type === "shell");
  const currentTerminal =
    shellTerminals.find((t) => t.id === activeTerminalId) ?? shellTerminals[shellTerminals.length - 1];
  const currentId = currentTerminal?.id ?? null;

  // Desktop shells this phone is not showing yet.
  const localTerminalIds = new Set(terminals.map((t) => t.id));
  const availableRemoteTerminals = remoteTerminals.filter(
    (rt) => rt.type === "shell" && !localTerminalIds.has(rt.id)
  );

  const openShell = useCallback(async () => {
    if (!projectPath) return false;
    setSpawning(true);
    try {
      await spawnTerminal(projectPath);
      return true;
    } catch (err) {
      showAlert("Error", errorText(err, "Failed to start a terminal"));
      return false;
    } finally {
      setSpawning(false);
    }
  }, [projectPath, spawnTerminal]);

  // Open a shell the first time the tab is shown.
  const shellCount = shellTerminals.length;
  useEffect(() => {
    if (!active || !projectPath || !isConnected || autoLaunched.current) return;
    autoLaunched.current = true;
    if (shellCount === 0) openShell();
  }, [active, projectPath, isConnected, shellCount, openShell]);

  // Leaving the tab drops the keyboard; coming back restores what was focused.
  useEffect(() => {
    if (active) {
      const target = focusOnReturn.current;
      focusOnReturn.current = null;
      if (target === "input") inputRef.current?.focus();
      else if (target === "terminal" && currentId) xterms.current.get(currentId)?.focus();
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

  const handleCloseTerminal = async (terminal: MobileTerminal) => {
    haptics.impact("medium");
    xterms.current.delete(terminal.id);
    if (terminal.source === "remote") {
      // Stop watching; it keeps running on the desktop.
      detachRemoteTerminal(terminal.id);
    } else {
      await killTerminal(terminal.id);
    }
  };

  const handleAttachRemoteTerminal = (remoteTerminal: RemoteTerminal) => {
    attachRemoteTerminal(remoteTerminal);
    setShowRemoteTerminals(false);
    haptics.impact("light");
  };

  const handleSelect = (terminalId: string) => {
    if (terminalId === currentId) return;
    setActiveTerminal(terminalId);
    haptics.selection();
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
    sendInput(currentId, "\n");
    haptics.impact("light");
  };

  const handleClear = () => {
    if (!currentId) return;
    xterms.current.get(currentId)?.clear();
    useTerminalStore.getState().clearOutput(currentId);
    haptics.impact("light");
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
      const message = errorText(err, "Failed to generate command");
      showAlert(
        "Error",
        // With no key in the desktop's settings the command never gets one.
        /api.?key/i.test(message) ? "No API key provided. Set your API key in Settings on the desktop." : message
      );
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

  // RemoteXterm's hide-keyboard key only blurs the terminal itself; when the
  // keyboard belongs to one of our fields, drop that too.
  const handleKeyBarClick = (e: React.MouseEvent) => {
    if (!(e.target as HTMLElement).closest('button[aria-label="Hide keyboard"]')) return;
    const focused = document.activeElement as HTMLElement | null;
    if (focused && rootRef.current?.contains(focused)) focused.blur();
  };

  if (!isConnected || !activeProject) {
    return (
      <>
        <ProjectBar />
        <ProjectGate what="the terminal" />
      </>
    );
  }

  const remoteList = (
    <>
      <div className="mb-1 flex items-center gap-2">
        <Monitor className="size-4 shrink-0 text-primary" />
        <span className="text-sm font-medium text-foreground">Desktop Terminal Sessions</span>
      </div>
      <p className="mb-2 text-xs text-muted-foreground">Tap to attach to an existing desktop terminal</p>
      <div className="flex flex-col gap-1">
        {availableRemoteTerminals.map((rt) => (
          <button
            key={rt.id}
            className="m-pressable flex min-h-11 items-center gap-2 rounded-lg bg-secondary px-2.5 py-1.5 text-left"
            onClick={() => handleAttachRemoteTerminal(rt)}
          >
            <TerminalIcon className="size-3.5 shrink-0 text-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm text-foreground">{rt.title}</span>
              <span className="block truncate text-xs text-muted-foreground">{rt.cwd}</span>
            </span>
            <Link className="size-3.5 shrink-0 text-primary" />
          </button>
        ))}
      </div>
    </>
  );

  return (
    <>
      <ProjectBar />
      <div ref={rootRef} className="m-bottom-inset flex min-h-0 flex-1 flex-col md:flex-row">
        {/* Wide displays: the terminal list is a permanent column. */}
        <aside className="hidden w-64 shrink-0 flex-col border-r border-border bg-card md:flex lg:w-72">
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
            <SectionLabel className="mb-2">Terminals</SectionLabel>
            <div className="flex flex-col gap-1">
              {shellTerminals.map((terminal) => {
                const selected = terminal.id === currentId;
                const remote = terminal.source === "remote";
                return (
                  <div
                    key={terminal.id}
                    className={cn("flex items-center rounded-lg", selected ? "bg-secondary" : "bg-transparent")}
                  >
                    <button
                      className="m-pressable flex min-h-11 min-w-0 flex-1 items-center gap-2 py-1.5 pl-2.5 text-left"
                      aria-current={selected}
                      onClick={() => handleSelect(terminal.id)}
                    >
                      {remote ? (
                        <Monitor className="size-3.5 shrink-0 text-primary" />
                      ) : (
                        <TerminalIcon
                          className={cn("size-3.5 shrink-0", selected ? "text-foreground" : "text-muted-foreground")}
                        />
                      )}
                      <span className="min-w-0 flex-1">
                        <span
                          className={cn("block truncate text-sm", selected ? "text-foreground" : "text-muted-foreground")}
                        >
                          {terminal.title}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {remote ? "Connected to desktop terminal" : terminal.cwd}
                        </span>
                      </span>
                    </button>
                    <button
                      className="m-pressable flex size-11 shrink-0 items-center justify-center text-muted-foreground"
                      aria-label={remote ? `Detach ${terminal.title}` : `Close ${terminal.title}`}
                      onClick={() => handleCloseTerminal(terminal)}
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
              className="mt-2 w-full"
              icon={<Plus className="size-4" />}
              loading={spawning}
              onClick={handleNewTerminal}
            >
              New Shell
            </MButton>
            {availableRemoteTerminals.length > 0 && <div className="mt-5">{remoteList}</div>}
          </div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Narrow displays: tabs. Wide: the open terminal's name. */}
          <div className="flex shrink-0 items-center border-b border-border py-0.5 pl-2 pr-1">
            <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto scrollbar-none md:hidden">
              {shellTerminals.map((terminal) => {
                const selected = terminal.id === currentId;
                const remote = terminal.source === "remote";
                return (
                  <div
                    key={terminal.id}
                    className={cn("flex shrink-0 items-center rounded-lg", selected ? "bg-secondary" : "bg-transparent")}
                  >
                    <button
                      className="m-pressable flex h-9 max-w-40 items-center gap-2 pl-3"
                      aria-current={selected}
                      onClick={() => handleSelect(terminal.id)}
                    >
                      {remote ? (
                        <Monitor className="size-3.5 shrink-0 text-primary" />
                      ) : (
                        <TerminalIcon
                          className={cn("size-3.5 shrink-0", selected ? "text-foreground" : "text-muted-foreground")}
                        />
                      )}
                      <span className={cn("truncate text-sm", selected ? "text-foreground" : "text-muted-foreground")}>
                        {terminal.title}
                      </span>
                    </button>
                    <button
                      className="m-pressable flex h-9 w-9 shrink-0 items-center justify-center text-muted-foreground"
                      aria-label={remote ? `Detach ${terminal.title}` : `Close ${terminal.title}`}
                      onClick={() => handleCloseTerminal(terminal)}
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
            <div className="hidden min-w-0 flex-1 items-center gap-2 px-1 md:flex">
              {currentTerminal && (
                <>
                  <span className="shrink-0 text-sm font-medium text-foreground">{currentTerminal.title}</span>
                  <span className="truncate text-xs text-muted-foreground">
                    {currentTerminal.source === "remote" ? "Connected to desktop terminal" : currentTerminal.cwd}
                  </span>
                </>
              )}
            </div>
            {currentTerminal && (
              <IconButton icon={Eraser} label="Clear" className="text-muted-foreground" onPointerDown={keepFocus} onClick={handleClear} />
            )}
            {availableRemoteTerminals.length > 0 && (
              <IconButton
                icon={Link}
                label="Desktop Terminal Sessions"
                aria-expanded={showRemoteTerminals}
                className={cn("text-primary md:hidden", showRemoteTerminals && "bg-secondary")}
                onClick={() => {
                  if (!showRemoteTerminals) useConnectionStore.getState().requestStatus();
                  setShowRemoteTerminals(!showRemoteTerminals);
                }}
              />
            )}
            <IconButton icon={Plus} label="New Shell" className="md:hidden" disabled={spawning} onClick={handleNewTerminal} />
          </div>

          {showRemoteTerminals && availableRemoteTerminals.length > 0 && (
            <div className="max-h-[45%] shrink-0 overflow-y-auto overscroll-contain border-b border-border bg-card p-3 md:hidden">
              {remoteList}
            </div>
          )}

          {/* One emulator per terminal stays mounted, so each keeps its scrollback. */}
          <div className="flex min-h-0 flex-1 flex-col" onClickCapture={handleKeyBarClick}>
            {shellTerminals.map((terminal) => (
              <RemoteXterm
                key={terminal.id}
                ref={(handle) => {
                  if (handle) xterms.current.set(terminal.id, handle);
                  else xterms.current.delete(terminal.id);
                }}
                terminalId={terminal.id}
                className={terminal.id === currentId ? "min-h-0 flex-1" : "hidden"}
                keyBar
              />
            ))}
            {shellTerminals.length === 0 &&
              (spawning ? (
                <div className="flex flex-1 items-center justify-center">
                  <Loader2 className="size-6 animate-spin text-muted-foreground" />
                </div>
              ) : (
                <EmptyState icon={TerminalIcon} title="Terminal ready" message={projectPath}>
                  <div className="flex flex-col items-stretch gap-2">
                    <MButton icon={<Plus className="size-4" />} onClick={handleNewTerminal}>
                      New Shell
                    </MButton>
                    {availableRemoteTerminals.length > 0 && (
                      <MButton
                        variant="outline"
                        className="md:hidden"
                        icon={<Link className="size-4" />}
                        onClick={() => setShowRemoteTerminals(true)}
                      >
                        Desktop Terminal Sessions
                      </MButton>
                    )}
                  </div>
                </EmptyState>
              ))}
          </div>

          {showNLT && (
            <div className="max-h-[55%] shrink-0 overflow-y-auto overscroll-contain border-t border-border bg-card p-3">
              <div className="mb-2 flex items-center gap-2">
                <Wand2 className="size-4 text-ai" />
                <span className="text-sm font-medium text-foreground">Natural Language Terminal</span>
              </div>
              <textarea
                className="block min-h-16 w-full resize-none rounded-xl border border-input bg-background p-3 text-foreground outline-none placeholder:text-muted-foreground focus:border-primary"
                placeholder="Describe what you want to do..."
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

          {/* A friendlier way to type than the emulator: history, no autocorrect, send on return. */}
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
              onPointerDown={keepFocus}
              onClick={() => setShowNLT(!showNLT)}
              className={cn(
                "m-pressable flex size-10 shrink-0 items-center justify-center rounded-lg text-primary",
                showNLT && "bg-secondary"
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
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  handleHistoryUp();
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  handleHistoryDown();
                }
              }}
              placeholder="Enter command..."
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="send"
              disabled={!currentId}
            />
            {historyIndex !== -1 && (
              <button
                type="button"
                aria-label="Next command"
                onPointerDown={keepFocus}
                onClick={handleHistoryDown}
                className="m-pressable flex h-11 w-9 shrink-0 items-center justify-center text-primary"
              >
                <ArrowDown className="size-[18px]" />
              </button>
            )}
            {commandHistory.length > 0 && (
              <button
                type="button"
                aria-label="Previous command"
                onPointerDown={keepFocus}
                onClick={handleHistoryUp}
                className="m-pressable flex h-11 w-9 shrink-0 items-center justify-center text-primary"
              >
                <History className="size-[18px]" />
              </button>
            )}
            <button
              type="button"
              aria-label="New line"
              onPointerDown={keepFocus}
              onClick={handleNewLine}
              disabled={!currentId}
              className="m-pressable flex h-11 w-9 shrink-0 items-center justify-center text-primary disabled:opacity-40"
            >
              <CornerDownLeft className="size-[18px]" />
            </button>
            <button
              type="submit"
              aria-label="Send"
              onPointerDown={keepFocus}
              disabled={!currentId || !input.trim()}
              className={cn(
                "m-pressable flex size-11 shrink-0 items-center justify-center",
                input.trim() ? "text-primary" : "text-muted-foreground"
              )}
            >
              <Send className="size-[18px]" />
            </button>
          </form>
        </div>
      </div>
    </>
  );
}
