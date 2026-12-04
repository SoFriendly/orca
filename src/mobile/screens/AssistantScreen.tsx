// Coding assistants (and plain shells) running on the desktop, one per tab.
// Assistants already running in this project on the desktop show up here too.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { cn } from "@/lib/utils";
import { BUILT_IN_ASSISTANTS } from "@/lib/assistants";
import { useConnectionStore } from "../stores/connectionStore";
import { useTerminalStore } from "../stores/terminalStore";
import { showAlert } from "../stores/uiStore";
import { haptics } from "../lib/platform";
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

interface AssistantTab {
  id: string;
  name: string;
  command: string;
  /** Null while the desktop is still starting it. */
  terminalId: string | null;
  /** "mobile": started from this phone, and killed when its tab is closed.
   *  "remote": started on the desktop; closing the tab only stops watching. */
  source: "mobile" | "remote";
  isShell: boolean;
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
  const remoteTerminals = useConnectionStore((s) => s.remoteTerminals);
  const hasReceivedInitialStatus = useConnectionStore((s) => s.hasReceivedInitialStatus);
  const localTerminals = useTerminalStore((s) => s.terminals);

  const [tabs, setTabs] = useState<AssistantTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [showLauncher, setShowLauncher] = useState(false);
  const [installedCommands, setInstalledCommands] = useState<string[]>([]);
  const [isCheckingInstalled, setIsCheckingInstalled] = useState(true);
  const terminalRef = useRef<RemoteXtermHandle>(null);
  const keyboardOpen = useKeyboardOpen();

  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  /** Desktop terminals we asked the desktop to stream to us. */
  const attachedIds = useRef(new Set<string>());
  /** Terminals whose tab was closed; never offered again. */
  const dismissedIds = useRef(new Set<string>());
  /** Terminals this phone started. They outlive a dropped connection on the
   *  desktop, so they are picked up again (and stay killable) on reconnect. */
  const spawned = useRef(new Map<string, { name: string; command: string }>());
  const lastActiveTerminal = useRef<string | null>(null);
  const firstLoadDone = useRef(false);

  const isConnected = status === "connected";
  const projectPath = activeProject?.path || "";
  const activeTab = tabs.find((t) => t.id === activeTabId);
  const activeTerminalId = activeTab?.terminalId ?? null;

  // Assistants on the desktop that belong to this project. The desktop reports
  // terminals from every open project, and another project's assistant would
  // be unrelated (and laid out for the desktop's width).
  const remoteAssistants = useMemo(() => {
    if (!projectPath) return [];
    const local = new Set(localTerminals.map((t) => t.id));
    return remoteTerminals.filter(
      (t) =>
        !local.has(t.id) &&
        (spawned.current.has(t.id) ||
          (t.type === "assistant" && (t.cwd === projectPath || t.cwd?.startsWith(projectPath + "/"))))
    );
  }, [remoteTerminals, localTerminals, projectPath]);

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

    const tabId = `${option.id}-${Date.now()}`;
    setTabs((prev) => [
      ...prev,
      { id: tabId, name: option.name, command: option.command, terminalId: null, source: "mobile", isShell: option.command === "" },
    ]);
    setActiveTabId(tabId);
    setShowLauncher(false);

    try {
      const terminalId = await useTerminalStore
        .getState()
        .spawnTerminal(path, option.command || undefined, "assistant", option.name);
      spawned.current.set(terminalId, { name: option.name, command: option.command });
      if (!tabsRef.current.some((t) => t.id === tabId)) {
        // Its tab was closed while it was starting. (If instead the connection
        // dropped, leave it to be picked up again on reconnect.)
        if (useConnectionStore.getState().status === "connected") {
          spawned.current.delete(terminalId);
          dismissedIds.current.add(terminalId);
          await useTerminalStore.getState().killTerminal(terminalId);
        }
        return;
      }
      setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, terminalId } : t)));
      haptics.impact("light");
    } catch (err) {
      console.error("[Assistant] Failed to spawn terminal:", err);
      if (!tabsRef.current.some((t) => t.id === tabId)) return;
      showAlert("Error", "Failed to launch assistant");
      const remaining = tabsRef.current.filter((t) => t.id !== tabId);
      setTabs((prev) => prev.filter((t) => t.id !== tabId));
      setActiveTabId((current) =>
        current === tabId ? remaining[remaining.length - 1]?.id ?? null : current
      );
    }
  }, []);

  // Show the desktop's assistants for this project as tabs, as they appear.
  // The first time, if there are none, start one.
  useEffect(() => {
    if (!isConnected || !projectPath || !hasReceivedInitialStatus) return;
    if (!firstLoadDone.current && isCheckingInstalled) return;
    // A terminal we are starting can show up in the desktop's list before we
    // learn its id; wait, or it would be mistaken for one of the desktop's.
    if (tabsRef.current.some((t) => !t.terminalId)) return;

    const known = new Set(tabsRef.current.map((t) => t.terminalId));
    const fresh = remoteAssistants.filter((t) => !known.has(t.id) && !dismissedIds.current.has(t.id));
    if (fresh.length > 0) {
      const newTabs: AssistantTab[] = fresh.map((remote) => {
        const mine = spawned.current.get(remote.id);
        return {
          id: `${mine ? "mobile" : "remote"}-${remote.id}`,
          name: mine?.name ?? remote.title,
          command: mine?.command ?? "",
          terminalId: remote.id,
          source: mine ? "mobile" : "remote",
          isShell: mine ? mine.command === "" : false,
        };
      });
      const { attachTerminal } = useConnectionStore.getState();
      fresh.forEach((remote) => {
        attachTerminal(remote.id);
        attachedIds.current.add(remote.id);
      });
      setTabs((prev) => [...prev, ...newTabs]);
      const preferred = newTabs.find((t) => t.terminalId === lastActiveTerminal.current) ?? newTabs[0];
      setActiveTabId((current) => current ?? preferred.id);
    }

    if (!firstLoadDone.current) {
      firstLoadDone.current = true;
      if (fresh.length === 0 && tabsRef.current.length === 0 && installedCommands.length > 0) {
        const command = installedCommands.includes("claude") ? "claude" : installedCommands[0];
        const option = ASSISTANT_OPTIONS.find((o) => o.command === command);
        if (option) launch(option);
      }
    }
  }, [isConnected, projectPath, hasReceivedInitialStatus, isCheckingInstalled, installedCommands, remoteAssistants, launch]);

  // A dropped connection takes every stream with it. Start clean; whatever is
  // still running on the desktop comes back as tabs once reconnected.
  useEffect(() => {
    if (isConnected) return;
    attachedIds.current.clear();
    setTabs([]);
    setActiveTabId(null);
    setShowLauncher(false);
  }, [isConnected]);

  useEffect(() => {
    if (activeTerminalId) lastActiveTerminal.current = activeTerminalId;
  }, [activeTerminalId]);

  // Stop watching desktop terminals if the screen ever goes away.
  useEffect(() => {
    const attached = attachedIds.current;
    return () => {
      const { detachTerminal } = useConnectionStore.getState();
      attached.forEach((id) => detachTerminal(id));
      attached.clear();
    };
  }, []);

  // Don't leave the keyboard typing into a terminal nobody can see.
  useEffect(() => {
    if (active) return;
    terminalRef.current?.blur();
    setShowLauncher(false);
  }, [active]);

  const closeTab = async (tabId: string) => {
    const tab = tabsRef.current.find((t) => t.id === tabId);
    if (!tab) return;
    const remaining = tabsRef.current.filter((t) => t.id !== tabId);
    setTabs((prev) => prev.filter((t) => t.id !== tabId));
    setActiveTabId((current) =>
      current === tabId ? remaining[remaining.length - 1]?.id ?? null : current
    );
    haptics.impact("medium");

    const terminalId = tab.terminalId;
    if (!terminalId) return; // Still starting; launch() kills it when it arrives.
    // The desktop's terminal list lags behind; don't let this one come back.
    dismissedIds.current.add(terminalId);
    attachedIds.current.delete(terminalId);
    if (tab.source === "remote") {
      // Started on the desktop: stop watching, leave it running.
      useConnectionStore.getState().detachTerminal(terminalId);
      useTerminalStore.getState().clearOutput(terminalId);
    } else {
      spawned.current.delete(terminalId);
      await useTerminalStore.getState().killTerminal(terminalId);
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
  const keepFocus = (e: React.PointerEvent | React.MouseEvent) => e.preventDefault();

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
            const selected = tab.id === activeTabId;
            const Icon = tab.isShell ? TerminalIcon : Bot;
            return (
              <div
                key={tab.id}
                className={cn("flex h-9 shrink-0 items-center rounded-lg", selected ? "bg-secondary" : "bg-transparent")}
              >
                <button
                  onPointerDown={keepFocus}
                  onClick={() => {
                    if (!selected) haptics.selection();
                    setActiveTabId(tab.id);
                  }}
                  aria-pressed={selected}
                  className={cn(
                    "m-pressable flex h-9 items-center gap-2 pl-3 pr-1 text-sm",
                    selected ? "text-foreground" : "text-muted-foreground"
                  )}
                >
                  {tab.terminalId ? <Icon className="size-3.5 shrink-0" /> : <Loader2 className="size-3.5 shrink-0 animate-spin" />}
                  <span className="max-w-36 truncate">{tab.name}</span>
                </button>
                <button
                  onClick={() => closeTab(tab.id)}
                  aria-label={`Close ${tab.name}`}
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
            <button onPointerDown={keepFocus} onClick={() => send("\n")} aria-label="New line" className={toolButton}>
              <CornerDownLeft className="size-5" />
            </button>
            <button onPointerDown={keepFocus} onClick={paste} aria-label="Paste" className={toolButton}>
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
        <IconButton icon={Plus} label="Launch assistant" onPointerDown={keepFocus} onClick={() => setShowLauncher(true)} />
      </div>

      {tabs.length === 0 ? (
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
              <p className="mt-4 text-sm text-muted-foreground">{activeTab?.name} starting...</p>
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
