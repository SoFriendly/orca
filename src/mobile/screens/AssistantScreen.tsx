// Coding assistants (and plain shells) running on the desktop, one per tab.
// Assistants already running in this project on the desktop show up here too.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  Braces,
  ChevronRight,
  ClipboardPaste,
  Code2,
  CornerDownLeft,
  ImagePlus,
  Loader2,
  Plus,
  Rocket,
  Sparkles,
  Terminal,
  TextSelect,
  X,
} from "lucide-react";
import { belongsToProject, type TerminalSession } from "@/lib/terminalSessions";
import { cn } from "@/lib/utils";
import { BUILT_IN_ASSISTANTS } from "@/lib/assistants";
import { useConnectionStore } from "../stores/connectionStore";
import { useTerminalStore } from "../stores/terminalStore";
import { applyTabOrder, showAlert, useUiStore } from "../stores/uiStore";
import { haptics, keyTap, readClipboard, readClipboardImage } from "../lib/platform";
import { formatPathForTerminal, prepareImageFile, uploadImageToDesktop } from "../lib/sendImage";
import { primaryHex } from "../native/chrome";
import { nativeSheets, useNativeSheet } from "../native/sheets";
import { ProjectBar, ProjectGate } from "../components/common";
import { ScrollableTabStrip, TabManageSheets, useSortableTabs } from "../components/SortableTabs";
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

/** Distinct visual identity per assistant so the picker and tabs are immediately scannable. */
function assistantMeta(idOrTitle: string): {
  icon: typeof Sparkles;
  sfSymbol: string;
  badgeClass: string;
  tabIconClass: string;
} {
  const key = idOrTitle.toLowerCase();
  if (key.includes("claude")) {
    return {
      icon: Sparkles,
      sfSymbol: "sparkles",
      badgeClass: "bg-amber-500/15 text-amber-500",
      tabIconClass: "text-amber-500",
    };
  }
  if (key.includes("agy") || key.includes("antigravity")) {
    return {
      icon: Rocket,
      sfSymbol: "bolt.fill",
      badgeClass: "bg-primary/15 text-primary",
      tabIconClass: "text-primary",
    };
  }
  if (key.includes("codex")) {
    return {
      icon: Code2,
      sfSymbol: "chevron.left.forwardslash.chevron.right",
      badgeClass: "bg-emerald-500/15 text-emerald-500",
      tabIconClass: "text-emerald-500",
    };
  }
  if (key.includes("opencode")) {
    return {
      icon: Braces,
      sfSymbol: "curlybraces",
      badgeClass: "bg-sky-500/15 text-sky-500",
      tabIconClass: "text-sky-500",
    };
  }
  return {
    icon: Terminal,
    sfSymbol: "apple.terminal",
    badgeClass: "bg-success-soft text-success",
    tabIconClass: "text-success",
  };
}

/** What to offer when the desktop can't say what is installed. */
const FALLBACK_INSTALLED = BUILT_IN_ASSISTANTS.map((a) => a.command);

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
        const meta = assistantMeta(option.id);
        const Icon = meta.icon;
        return (
          <button
            key={option.id}
            disabled={!isInstalled}
            onClick={() => onPick(option)}
            className="m-pressable flex min-h-16 w-full items-center gap-3.5 rounded-2xl bg-card p-3.5 text-left shadow-sm ring-1 ring-border/70 disabled:opacity-50"
          >
            <div
              className={cn(
                "flex size-10 shrink-0 items-center justify-center rounded-xl",
                isInstalled ? meta.badgeClass : "bg-muted text-muted-foreground"
              )}
            >
              <Icon className="size-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className={cn("text-[15px] font-semibold", isInstalled ? "text-foreground" : "text-muted-foreground")}>
                {option.name}
              </div>
              <div className="line-clamp-2 text-xs text-muted-foreground">{option.description}</div>
            </div>
            {isInstalled ? (
              <ChevronRight className="size-4 shrink-0 text-muted-foreground/70" />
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
  const projectId = activeProject?.id || "";
  const orderKey = `${projectId}:assistant`;
  const savedOrder = useUiStore((s) => s.tabOrderByKey[orderKey]);
  const tabs = useMemo(() => {
    const raw = remoteTerminals.filter(
      (t) => t.type === "assistant" && activeProject && belongsToProject(t, activeProject, projects)
    );
    return applyTabOrder(raw, savedOrder);
  }, [remoteTerminals, activeProject, projects, savedOrder]);
  const [starting, setStarting] = useState(false);
  const [activeTabByProject, setActiveTabByProject] = useState<Record<string, string>>({});
  const [showLauncher, setShowLauncher] = useState(false);
  const [menuTab, setMenuTab] = useState<TerminalSession | null>(null);
  const [renameTab, setRenameTab] = useState<TerminalSession | null>(null);
  const [installedCommands, setInstalledCommands] = useState<string[]>([]);
  const [isCheckingInstalled, setIsCheckingInstalled] = useState(true);
  const [sendingImage, setSendingImage] = useState(false);
  const terminalRef = useRef<RemoteXtermHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isConnected = status === "connected";
  const activeTabId = projectId ? activeTabByProject[projectId] : undefined;
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const activeTerminalId = activeTab?.id;

  const setActiveTabForProject = useCallback(
    (tabId: string) => {
      const pid = useConnectionStore.getState().activeProject?.id;
      if (!pid) return;
      setActiveTabByProject((prev) => ({ ...prev, [pid]: tabId }));
    },
    []
  );

  const sortable = useSortableTabs({
    orderKey,
    items: tabs,
    axis: "x",
    onSelect: (id) => {
      if (id !== activeTerminalId) haptics.selection();
      setActiveTabForProject(id);
    },
    onLongPress: (tab) => setMenuTab(tab),
    onDoubleTap: (tab) => setRenameTab(tab),
  });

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
    const project = useConnectionStore.getState().activeProject;
    if (!project) return;

    setStarting(true);
    setShowLauncher(false);
    try {
      const id = await useTerminalStore.getState().spawnTerminal(project.path, option.command, "assistant", option.name);
      setActiveTabByProject((prev) => ({ ...prev, [project.id]: id }));
      haptics.impact("light");
    } catch (err) {
      showAlert("Failed to launch assistant", String(err));
    } finally {
      setStarting(false);
    }
  }, []);

  // Don't leave the keyboard typing into a terminal nobody can see.
  useEffect(() => {
    if (active) return;
    terminalRef.current?.blur();
    setShowLauncher(false);
  }, [active]);

  // Refresh status whenever returning to this tab or switching projects so desktop-spawned assistants show up immediately.
  useEffect(() => {
    if (active && isConnected) useConnectionStore.getState().requestStatus();
  }, [active, isConnected, projectId]);

  const useNativeLauncher = nativeSheets();
  const availableOptions = ASSISTANT_OPTIONS.filter(
    (o) => o.command === "" || installedCommands.includes(o.command)
  );
  useNativeSheet(
    "launch-assistant",
    showLauncher && active && useNativeLauncher,
    [
      { id: "header", kind: "header", label: "Launch Assistant", detail: activeProject?.name, sfSymbol: "sparkles" },
      ...availableOptions.map((option) => ({
        id: `launch:${option.id}`,
        label: option.name,
        detail: option.description,
        sfSymbol: assistantMeta(option.id).sfSymbol,
      })),
    ],
    {
      onClose: () => setShowLauncher(false),
      onRow: (rowId) => {
        const opt = ASSISTANT_OPTIONS.find((o) => `launch:${o.id}` === rowId);
        if (opt) launch(opt);
      },
    },
    primaryHex()
  );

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

  const pasteIntoTerminal = (text: string) => {
    if (terminalRef.current) terminalRef.current.paste(text);
    else send(text);
    haptics.impact("light");
  };

  const uploadAndAttachImage = async (image: { base64: string; mime: string }) => {
    setSendingImage(true);
    try {
      const desktopPath = await uploadImageToDesktop(image);
      pasteIntoTerminal(formatPathForTerminal(desktopPath));
      haptics.notify("success");
    } catch (err) {
      showAlert("Send Image", err instanceof Error ? err.message : String(err));
    } finally {
      setSendingImage(false);
    }
  };

  const handleImagePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || sendingImage) return;
    setSendingImage(true);
    try {
      const prepared = await prepareImageFile(file);
      const desktopPath = await uploadImageToDesktop(prepared);
      pasteIntoTerminal(formatPathForTerminal(desktopPath));
      haptics.notify("success");
    } catch (err) {
      showAlert("Send Image", err instanceof Error ? err.message : String(err));
    } finally {
      setSendingImage(false);
    }
  };

  const paste = async () => {
    try {
      const text = await readClipboard();
      if (text) {
        pasteIntoTerminal(text);
        return;
      }
      const image = await readClipboardImage();
      if (image) {
        await uploadAndAttachImage(image);
        return;
      }
    } catch {
      showAlert("Paste", "Could not read the clipboard.");
    }
  };

  if (!isConnected || !activeProject) {
    return (
      <>
        <ProjectBar />
        <ProjectGate what="coding assistants" />
      </>
    );
  }

  const toolButton =
    "m-pressable flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-primary";

  return (
    <>
      <ProjectBar />

      {/* Sessions bar: shown once there are running sessions */}
      {tabs.length > 0 && (
        <div className="flex min-h-12 shrink-0 items-center border-b border-border/80 bg-card/50 pl-2 pr-1">
          <ScrollableTabStrip watchKey={tabs.map((t) => `${t.id}:${t.title}`).join("|")}>
            {tabs.map((tab) => {
              const selected = tab.id === activeTerminalId;
              const dragging = sortable.draggingId === tab.id;
              const meta = assistantMeta(tab.title);
              const Icon = meta.icon;
              return (
                <div
                  key={tab.id}
                  ref={sortable.registerRef(tab.id)}
                  style={sortable.getDragStyle(tab.id)}
                  {...sortable.getItemProps(tab)}
                  aria-pressed={selected}
                  className={cn(
                    "flex h-9 shrink-0 select-none items-center rounded-xl border transition-shadow",
                    dragging
                      ? "border-primary bg-card shadow-lg"
                      : selected
                        ? "border-border bg-card shadow-sm"
                        : "border-transparent bg-transparent"
                  )}
                >
                  <div
                    className={cn(
                      "flex h-full items-center gap-2 pl-3 pr-1 text-sm font-medium",
                      selected ? "text-foreground" : "text-muted-foreground"
                    )}
                  >
                    <Icon className={cn("size-3.5 shrink-0", selected ? meta.tabIconClass : "text-muted-foreground")} />
                    <span className="max-w-36 truncate">{tab.title}</span>
                  </div>
                  <button
                    type="button"
                    data-tab-close
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(tab.id);
                    }}
                    aria-label={`Close ${tab.title}`}
                    className="m-pressable flex h-full w-8 items-center justify-center text-muted-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              );
            })}
          </ScrollableTabStrip>

          {activeTab && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={handleImagePicked}
              />
              <button type="button" {...keyTap(() => send("\r"))} aria-label="Enter" className={toolButton}>
                <CornerDownLeft className="size-[18px]" />
              </button>
              <button
                type="button"
                disabled={sendingImage}
                onClick={() => {
                  haptics.selection();
                  fileInputRef.current?.click();
                }}
                aria-label="Send image"
                className={cn(toolButton, sendingImage && "opacity-60")}
              >
                {sendingImage ? (
                  <Loader2 className="size-[18px] animate-spin" />
                ) : (
                  <ImagePlus className="size-[18px]" />
                )}
              </button>
              <button
                type="button"
                {...keyTap(() => terminalRef.current?.openCopySheet())}
                aria-label="Select and copy text"
                className={toolButton}
              >
                <TextSelect className="size-[18px]" />
              </button>
              <button type="button" {...keyTap(paste)} aria-label="Paste" className={toolButton}>
                <ClipboardPaste className="size-[18px]" />
              </button>
            </>
          )}
          <IconButton icon={Plus} label="Launch assistant" {...keyTap(() => setShowLauncher(true))} />
        </div>
      )}

      {!activeTerminalId && !starting ? (
        <div className="m-scroll">
          <div className="m-content px-5 py-6">
            <div className="flex flex-col items-center px-4 pb-6 text-center">
              <div className="mb-3.5 flex size-14 items-center justify-center rounded-2xl bg-primary/12 text-primary">
                <Bot className="size-7" />
              </div>
              <h2 className="text-lg font-semibold text-foreground">
                {isCheckingInstalled ? "Checking assistants…" : "Launch an Assistant"}
              </h2>
              <p className="mt-1 max-w-xs text-sm text-muted-foreground">
                {isCheckingInstalled
                  ? "Looking for installed coding assistants on your desktop"
                  : `Start a coding assistant in ${activeProject.name}`}
              </p>
            </div>
            <SectionLabel className="mb-2.5">Available on Desktop</SectionLabel>
            <AssistantPicker installed={installedCommands} checking={isCheckingInstalled} onPick={launch} />
          </div>
        </div>
      ) : (
        <div className="m-bottom-inset m-bottom-flush-keys flex min-h-0 flex-1 flex-col">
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
              <Loader2 className="size-7 animate-spin text-primary" />
              <p className="mt-3.5 text-sm text-muted-foreground">Starting assistant…</p>
            </div>
          )}
        </div>
      )}

      <Sheet
        open={showLauncher && active && !useNativeLauncher}
        onClose={() => setShowLauncher(false)}
        title="Launch Assistant"
        icon={<Bot className="size-5 text-primary" />}
      >
        <AssistantPicker installed={installedCommands} checking={isCheckingInstalled} onPick={launch} />
      </Sheet>

      <TabManageSheets
        orderKey={orderKey}
        items={tabs}
        axis="x"
        menuTab={active ? menuTab : null}
        renameTab={active ? renameTab : null}
        onCloseMenu={() => setMenuTab(null)}
        onOpenRename={(tab) => setRenameTab(tab)}
        onCloseRename={() => setRenameTab(null)}
        onCloseTab={closeTab}
      />
    </>
  );
}
