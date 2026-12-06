import { AssistantIcon, assistantLogo } from "@/components/icons/AssistantIcon";
import { useMacViewer, closeMacWindow } from "../lib/desktopSurface";
import { MacWindowViewer } from "../components/MacWindowViewer";
import { MacAppIcon } from "../components/MacAppIcon";
import { DockApps } from "../components/DockApps";
import DesktopSheet from "./DesktopSheet";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ClipboardPaste,
  CornerDownLeft,
  ImagePlus,
  Loader2,
  Plus,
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
import { useNativeSheets, useNativeSheet } from "../native/sheets";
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
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      {ASSISTANT_OPTIONS.map((option) => {
        const isShell = option.command === "";
        const isInstalled = isShell || installed.includes(option.command);
        return (
          <button
            key={option.id}
            disabled={!isInstalled}
            onClick={() => onPick(option)}
            className="m-pressable flex min-h-12 w-full items-center gap-2 rounded-xl bg-card px-2.5 py-2 text-left shadow-sm ring-1 ring-border/70 disabled:opacity-50"
          >
            <div
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-xl",
                isShell ? "bg-success-soft text-success" : "bg-muted/50"
              )}
            >
              <AssistantIcon identity={option.id} className="size-6" />
            </div>
            <div className="min-w-0 flex-1">
              <div className={cn("text-sm font-semibold", isInstalled ? "text-foreground" : "text-muted-foreground")}>
                {option.name}
              </div>
            </div>
            {!isInstalled && (checking ? (
              <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
            ) : (
              <Badge>Unavailable</Badge>
            ))}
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
  const macDesktop = useConnectionStore((s) => s.macDesktop);
  const portal = useConnectionStore((s) => s.activePortalId);
  const allWindows = useMacViewer((s) => s.tabs);
  const selectedWindow = useMacViewer((s) => s.selected);
  const windows = allWindows.filter(
    (window) => window.portal === portal && window.project === (activeProject?.id ?? null)
  );
  const viewer = windows.find((window) => window.key === selectedWindow);
  const selectedWindowTab = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (active && viewer) {
      selectedWindowTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [active, viewer?.key]);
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
  const [browserFilter, setBrowserFilter] = useState<string | null>(null);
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
  const resumeInput = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (active && viewer) {
      terminalRef.current?.blur();
      return;
    }
    if (active && activeTerminalId && resumeInput.current === activeTerminalId) {
      terminalRef.current?.focus();
    }
    resumeInput.current = null;
  }, [active, activeTerminalId, viewer?.key]);

  const setActiveTabForProject = useCallback(
    (tabId: string) => {
      useMacViewer.setState({ selected: null });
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
    if (!project) { showAlert("Select a project to launch a coding assistant."); return; }

    setStarting(true);
    setShowLauncher(false);
    try {
      const id = await useTerminalStore.getState().spawnTerminal(project.path, option.command, "assistant", option.name);
      useMacViewer.setState({ selected: null });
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
    setBrowserFilter(null);
  }, [active]);

  // Refresh status whenever returning to this tab or switching projects so desktop-spawned assistants show up immediately.
  useEffect(() => {
    if (active && isConnected) useConnectionStore.getState().requestStatus();
  }, [active, isConnected, projectId]);

  const useNativeLauncher = useNativeSheets() && !macDesktop;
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
        image: assistantLogo(option.id),
        sfSymbol: option.id === "shell" ? "apple.terminal" : undefined,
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

  const launcher = (
    <>
      <SectionLabel className="mb-2">Assistants</SectionLabel>
      <AssistantPicker installed={installedCommands} checking={isCheckingInstalled} onPick={launch} />
      {macDesktop && <DockApps key={portal} onOpened={() => setShowLauncher(false)} onBrowse={(filter) => {
        setShowLauncher(false);
        setBrowserFilter(filter);
      }} />}
    </>
  );

  if (!isConnected || (!activeProject && !macDesktop)) {
    return (
      <>
        <ProjectBar />
        <ProjectGate what="coding assistants" />
      </>
    );
  }

  return (
    <>
      <ProjectBar />

      {/* Sessions bar: shown once there are running sessions */}
      {(tabs.length > 0 || windows.length > 0) && (
        <div className="flex min-h-12 shrink-0 items-center border-b border-border/80 bg-card/50 pl-2 pr-1">
          <ScrollableTabStrip watchKey={[...tabs.map((t) => t.title), ...windows.map((w) => w.key)].join("|")}>
            {tabs.map((tab) => {
              const selected = !viewer && tab.id === activeTerminalId;
              const dragging = sortable.draggingId === tab.id;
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
                    <AssistantIcon identity={tab.assistantCommand ?? tab.title} className="size-4 shrink-0" />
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
            {windows.map((window) => {
              const selected = window.key === viewer?.key;
              return (
                <div key={window.key} className={cn(
                  "flex h-9 shrink-0 items-center rounded-xl border",
                  selected ? "border-border bg-card shadow-sm" : "border-transparent text-muted-foreground"
                )}>
                  <button
                    ref={selected ? selectedWindowTab : undefined}
                    className="m-pressable flex h-full items-center gap-2 pl-3 pr-1 text-sm font-medium"
                    aria-pressed={selected}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => useMacViewer.setState({ selected: window.key })}
                  >
                    <MacAppIcon icon={window.window?.icon} className="size-4 shrink-0 object-contain" />
                    <span className="max-w-36 truncate">{window.title}</span>
                  </button>
                  <button
                    aria-label={`Close ${window.title}`}
                    className="m-pressable flex h-full w-8 items-center justify-center text-muted-foreground"
                    onClick={() => closeMacWindow(window.key)}
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              );
            })}
          </ScrollableTabStrip>

          <IconButton icon={Plus} label="Launch app or assistant" {...keyTap(() => setShowLauncher(true))} />
        </div>
      )}

      {viewer && active && <MacWindowViewer key={viewer.key} viewer={viewer} />}
      {!activeTerminalId && !starting ? !viewer && (
        <div className="m-scroll">
          <div className="m-content px-4 py-4">{active && !showLauncher && browserFilter === null && launcher}</div>
        </div>
      ) : (
        <div
          className={cn("m-bottom-inset m-bottom-flush-keys min-h-0 flex-1 flex-col", viewer ? "hidden" : "flex")}
          onBlur={e => {
            if (e.target instanceof HTMLTextAreaElement && useMacViewer.getState().selected) {
              resumeInput.current = activeTerminalId ?? null;
            }
          }}
        >
          {activeTerminalId ? (
            <RemoteXterm
              ref={terminalRef}
              key={activeTerminalId}
              terminalId={activeTerminalId}
              className="min-h-0 flex-1"
              keyBar={active && !viewer}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={handleImagePicked}
              />
              <button type="button" {...keyTap(() => send("\r"))} aria-label="Enter" className="m-capsule-key">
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
                className={cn("m-capsule-key", sendingImage && "opacity-60")}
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
                className="m-capsule-key"
              >
                <TextSelect className="size-[18px]" />
              </button>
              <button type="button" {...keyTap(paste)} aria-label="Paste" className="m-capsule-key">
                <ClipboardPaste className="size-[18px]" />
              </button>
            </RemoteXterm>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center">
              <Loader2 className="size-7 animate-spin text-primary" />
              <p className="mt-3.5 text-sm text-muted-foreground">Starting assistant…</p>
            </div>
          )}
        </div>
      )}

      {browserFilter !== null && active && macDesktop && (
        <DesktopSheet
          key={portal}
          initialTab={browserFilter ? "Windows" : "Apps"}
          initialAppFilter={browserFilter}
          onClose={() => setBrowserFilter(null)}
        />
      )}
      <Sheet
        open={showLauncher && active && !useNativeLauncher}
        onClose={() => setShowLauncher(false)}
        title={macDesktop ? "Launch" : "Launch Assistant"}
      >
        {launcher}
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
