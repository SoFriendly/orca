// Coding assistants (and plain shells) running on the desktop, one per tab.
// Assistants already running in this project on the desktop show up here too.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  CornerDownLeft,
  Keyboard,
  Loader2,
  Plus,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { belongsToProject } from "@/lib/terminalSessions";
import { cn } from "@/lib/utils";
import { BUILT_IN_ASSISTANTS } from "@/lib/assistants";
import { useConnectionStore } from "../stores/connectionStore";
import { useTerminalStore } from "../stores/terminalStore";
import { showAlert } from "../stores/uiStore";
import { haptics, keyTap } from "../lib/platform";
import { ProjectBar, ProjectGate } from "../components/common";
import { Badge, IconButton, SectionLabel, Sheet } from "../components/ui";
import RemoteXterm, { type RemoteXtermHandle } from "../components/RemoteXterm";

interface AssistantOption {
  id: string;
  name: string;
  /** Empty for a plain login shell. */
  command: string;
  description: string;
}

const ASSISTANT_OPTIONS: AssistantOption[] = [
  ...BUILT_IN_ASSISTANTS.map(({ id, name, command, description }) => ({ id, name, command, description })),
  { id: "shell", name: "Shell", command: "", description: "A plain shell in this project" },
];

/** What to offer when the desktop can't say what is installed. */
const FALLBACK_INSTALLED = BUILT_IN_ASSISTANTS.map((a) => a.command);

function useKeyboardOpen() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => setOpen(window.innerHeight - viewport.height > 120);
    viewport.addEventListener("resize", update);
    update();
    return () => viewport.removeEventListener("resize", update);
  }, []);
  return open;
}

function AssistantPicker({
  installed,
  checking,
  onPick,
}: {
  installed: string[];
  checking: boolean;
  onPick: (option: AssistantOption) => void;
}) {
  return (
    <div className="grid gap-2.5 sm:grid-cols-2">
      {ASSISTANT_OPTIONS.map((option) => {
        const isShell = option.command === "";
        const isInstalled = isShell || installed.includes(option.command);
        return (
          <button
            key={option.id}
            disabled={!isInstalled}
            onClick={() => onPick(option)}
            className="m-pressable flex min-h-16 w-full items-center gap-3 rounded-xl border border-border bg-card p-3.5 text-left disabled:opacity-60"
          >
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted">
              {isShell ? (
                <TerminalIcon className="size-5 text-success" />
              ) : (
                <Bot className={cn("size-5", isInstalled ? "text-info" : "text-muted-foreground")} />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className={cn("text-[15px] font-medium", isInstalled ? "text-foreground" : "text-muted-foreground")}>
                {option.name}
              </div>
              <div className="text-xs text-muted-foreground">{option.description}</div>
            </div>
            {isInstalled ? (
              <Check className="size-4 shrink-0 text-success" />
            ) : checking ? (
              <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
            ) : (
              <Badge>Not installed</Badge>
            )}
          </button>
        );
      })}
    </div>
  );
}

export default function AssistantScreen({ active = true }: { active?: boolean }) {
  const status = useConnectionStore((s) => s.status);
  const activeProject = useConnectionStore((s) => s.activeProject);
  const projects = useConnectionStore((s) => s.availableProjects);
  const remoteTerminals = useConnectionStore((s) => s.remoteTerminals);
  const hasReceivedInitialStatus = useConnectionStore((s) => s.hasReceivedInitialStatus);
  const tabs = remoteTerminals.filter((t) => t.type === "assistant" && activeProject && belongsToProject(t, activeProject, projects));
  const [starting, setStarting] = useState(false);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [showLauncher, setShowLauncher] = useState(false);
  const [installedCommands, setInstalledCommands] = useState<string[]>([]);
  const [isCheckingInstalled, setIsCheckingInstalled] = useState(true);
  const terminalRef = useRef<RemoteXtermHandle>(null);
  const keyboardOpen = useKeyboardOpen();

  const firstLoadDone = useRef(false);
  const isConnected = status === "connected";
  const projectPath = activeProject?.path || "";
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const activeTerminalId = activeTab?.id;

  // Which assistants does the desktop have installed?
  useEffect(() => {
    if (!isConnected) {
      setIsCheckingInstalled(false);
      return;
    }
    let mounted = true;
    setIsCheckingInstalled(true);
    // If the desktop is slow to answer, offer everything rather than nothing.
    const timeout = setTimeout(() => {
      if (!mounted) return;
      setInstalledCommands(FALLBACK_INSTALLED);
      setIsCheckingInstalled(false);
    }, 10_000);
    useConnectionStore
      .getState()
      .invoke<string[]>("check_installed_assistants")
      .then((installed) => {
        if (mounted) setInstalledCommands(installed);
      })
      .catch(() => {
        if (mounted) setInstalledCommands(FALLBACK_INSTALLED);
      })
      .finally(() => {
        clearTimeout(timeout);
        if (mounted) setIsCheckingInstalled(false);
      });
    return () => {
      mounted = false;
      clearTimeout(timeout);
    };
  }, [isConnected]);

  const launch = useCallback(async (option: AssistantOption) => {
    const path = useConnectionStore.getState().activeProject?.path;
    if (!path) return;

    setStarting(true);
    setShowLauncher(false);
    try {
      const id = await useTerminalStore.getState().spawnTerminal(path, option.command, "assistant", option.name);
      setActiveTabId(id);
      haptics.impact("light");
    } catch (err) {
      showAlert("Failed to launch assistant", String(err));
    } finally {
      setStarting(false);
    }
  }, []);

  useEffect(() => {
    if (!active || !isConnected || !projectPath || !hasReceivedInitialStatus || isCheckingInstalled || firstLoadDone.current) return;
    firstLoadDone.current = true;
    if (tabs.length || starting) return;
    const command = installedCommands.includes("claude") ? "claude" : installedCommands[0];
    const option = ASSISTANT_OPTIONS.find((o) => o.command === command);
    if (option) launch(option);
  }, [active, isConnected, projectPath, hasReceivedInitialStatus, isCheckingInstalled, tabs.length, starting, installedCommands, launch]);

  // Don't leave the keyboard typing into a terminal nobody can see.
  useEffect(() => {
    if (active) return;
    terminalRef.current?.blur();
    setShowLauncher(false);
  }, [active]);

  const closeTab = async (tabId: string) => {
    haptics.impact("medium");
    try {
      await useTerminalStore.getState().killTerminal(tabId);
    } catch (err) {
      showAlert("Could not close assistant", String(err));
    }
  };

  const send = (data: string) => {
    terminalRef.current?.send(data);
    haptics.impact("light");
  };

  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) send(text);
    } catch {
      showAlert("Paste", "Could not read the clipboard.");
    }
  };

  const toggleKeyboard = () => {
    if (keyboardOpen) terminalRef.current?.blur();
    else terminalRef.current?.focus();
  };

  // Buttons must not take focus from the terminal, or the keyboard drops.

  if (!isConnected || !activeProject) {
    return (
      <>
        <ProjectBar />
        <ProjectGate what="coding assistants" />
      </>
    );
  }

  const toolButton =
    "m-pressable flex h-11 w-10 shrink-0 items-center justify-center rounded-lg text-primary";

  return (
    <>
      <ProjectBar />

      {/* Sessions */}
      <div className="flex h-12 shrink-0 items-center border-b border-border pl-2 pr-1">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto scrollbar-none">
          {tabs.length === 0 && <SectionLabel>Assistants</SectionLabel>}
          {tabs.map((tab) => {
            const selected = tab.id === activeTerminalId;
            const Icon = tab.title === "Shell" ? TerminalIcon : Bot;
            return (
              <div
                key={tab.id}
                className={cn("flex h-9 shrink-0 items-center rounded-lg", selected ? "bg-secondary" : "bg-transparent")}
              >
                <button
                  {...keyTap(() => {
                    if (!selected) haptics.selection();
                    setActiveTabId(tab.id);
                  })}
                  aria-pressed={selected}
                  className={cn(
                    "m-pressable flex h-9 items-center gap-2 pl-3 pr-1 text-sm",
                    selected ? "text-foreground" : "text-muted-foreground"
                  )}
                >
                  <Icon className="size-3.5 shrink-0" />
                  <span className="max-w-36 truncate">{tab.title}</span>
                </button>
                <button
                  onClick={() => closeTab(tab.id)}
                  aria-label={`Close ${tab.title}`}
                  className="m-pressable flex h-9 w-9 items-center justify-center text-muted-foreground"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            );
          })}
        </div>

        {activeTerminalId && (
          <>
            <button {...keyTap(() => send("\n"))} aria-label="New line" className={toolButton}>
              <CornerDownLeft className="size-5" />
            </button>
            <button {...keyTap(paste)} aria-label="Paste" className={toolButton}>
              <ClipboardPaste className="size-[18px]" />
            </button>
            <button
              onClick={toggleKeyboard}
              aria-label={keyboardOpen ? "Hide keyboard" : "Show keyboard"}
              className={cn(toolButton, "w-12 gap-0.5")}
            >
              <Keyboard className="size-[18px]" />
              {keyboardOpen ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
            </button>
          </>
        )}
        <IconButton icon={Plus} label="Launch assistant" {...keyTap(() => setShowLauncher(true))} />
      </div>

      {!activeTerminalId && !starting ? (
        <div className="m-scroll">
          <div className="m-content px-4 py-6">
            <div className="flex flex-col items-center px-4 pb-6 text-center">
              <div className="mb-4 flex size-14 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                <Bot className="size-7" />
              </div>
              <h2 className="text-base font-semibold text-foreground">
                {isCheckingInstalled ? "Loading..." : "No assistants running"}
              </h2>
              <p className="mt-1.5 max-w-xs text-sm text-muted-foreground">
                {isCheckingInstalled
                  ? "Checking installed coding assistants..."
                  : "Tap + to launch a coding assistant"}
              </p>
            </div>
            <AssistantPicker installed={installedCommands} checking={isCheckingInstalled} onPick={launch} />
          </div>
        </div>
      ) : (
        <div className="m-bottom-inset flex min-h-0 flex-1 flex-col">
          {activeTerminalId ? (
            <RemoteXterm
              ref={terminalRef}
              key={activeTerminalId}
              terminalId={activeTerminalId}
              className="min-h-0 flex-1"
              keyBar
            />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center">
              <Bot className="size-8 text-muted-foreground" />
              <p className="mt-4 text-sm text-muted-foreground">Starting assistant…</p>
            </div>
          )}
        </div>
      )}

      <Sheet
        open={showLauncher && active}
        onClose={() => setShowLauncher(false)}
        title="Launch Assistant"
        icon={<Bot className="size-5 text-info" />}
      >
        <AssistantPicker installed={installedCommands} checking={isCheckingInstalled} onPick={launch} />
      </Sheet>
    </>
  );
}
