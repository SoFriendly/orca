import { openTerminalEditor } from "@/lib/openTerminalEditor";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import type { LinkedDevice, Project } from "@/types";
import { useSettingsStore } from "./settingsStore";

// The Remote Portal lets Orca on a phone drive this desktop. Phones connect
// straight to this machine over Tailscale; the Rust backend owns the socket
// server and this store mirrors its state for the settings screen.

interface PortalStatus {
  isEnabled: boolean;
  isListening: boolean;
  connectedClients: number;
  /** Linked devices with a live connection right now. */
  connectedDeviceIds: string[];
  port: number;
  tailscaleIp: string | null;
  tailscaleName: string | null;
  deviceId: string;
  deviceName: string;
  pairingCode: string;
  pairingPassphrase: string;
  linkedDevices: LinkedDevice[];
}

interface PortalState extends PortalStatus {
  error: string | null;

  // Desktop-spawned terminals (never forward these)
  localTerminalIds: Set<string>;

  enable: () => Promise<void>;
  disable: () => Promise<void>;
  setPort: (port: number) => Promise<void>;
  regeneratePairingCode: () => Promise<void>;
  removeDevice: (deviceId: string) => Promise<void>;
  setDeviceName: (name: string) => Promise<void>;
  registerLocalTerminal: (terminalId: string) => void;
  unregisterLocalTerminal: (terminalId: string) => void;
  syncFromBackend: () => Promise<void>;
  sendMessage: (message: Record<string, unknown>) => Promise<void>;

  // Internal: update state from backend events
  updateFromBackend: (data: Partial<PortalState>) => void;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const usePortalStore = create<PortalState>()(
  persist(
    (set, get) => {
      // Run a backend change, then re-read the portal's state.
      const change = async (command: string, args?: Record<string, unknown>) => {
        try {
          await invoke(command, args);
          set({ error: null });
        } catch (err) {
          console.error(`[Portal] ${command} failed:`, err);
          set({ error: errorText(err) });
        }
        await get().syncFromBackend();
      };

      return {
        isEnabled: false,
        isListening: false,
        connectedClients: 0,
        connectedDeviceIds: [],
        port: 47821,
        tailscaleIp: null,
        tailscaleName: null,
        error: null,
        deviceId: "",
        deviceName: "",
        pairingCode: "",
        pairingPassphrase: "",
        linkedDevices: [],
        localTerminalIds: new Set(),

        enable: async () => {
          await change("portal_enable");
          pushTheme();
        },
        disable: () => change("portal_disable"),
        setPort: (port) => change("portal_set_port", { port }),
        regeneratePairingCode: () => change("portal_regenerate_pairing"),
        removeDevice: (deviceId) => change("portal_remove_device", { deviceId }),
        setDeviceName: (name) => change("portal_set_device_name", { name }),

        registerLocalTerminal: (terminalId: string) => {
          set((state) => ({
            localTerminalIds: state.localTerminalIds.has(terminalId)
              ? state.localTerminalIds
              : new Set([...state.localTerminalIds, terminalId]),
          }));
        },

        unregisterLocalTerminal: (terminalId: string) => {
          set((state) => {
            if (!state.localTerminalIds.has(terminalId)) return {};
            const newSet = new Set(state.localTerminalIds);
            newSet.delete(terminalId);
            return { localTerminalIds: newSet };
          });
        },

        syncFromBackend: async () => {
          try {
            set(await invoke<PortalStatus>("portal_get_status"));
          } catch (err) {
            console.error("[Portal] Failed to sync from backend:", err);
          }
        },

        sendMessage: async (message: Record<string, unknown>) => {
          try {
            await invoke("portal_send_message", { message });
          } catch (err) {
            console.error("[Portal] Failed to send message:", err);
          }
        },

        updateFromBackend: (data: Partial<PortalState>) => {
          set(data);
        },
      };
    },
    {
      name: "orca-portal",
      partialize: (state) => ({
        // Only persist local terminal IDs, everything else comes from backend
        localTerminalIds: Array.from(state.localTerminalIds),
      }),
      merge: (persisted, current) => ({
        ...current,
        localTerminalIds: new Set(
          (persisted as { localTerminalIds?: string[] })?.localTerminalIds || []
        ),
      }),
    }
  )
);

// Phones set to follow the desktop theme get it with every status update.
function pushTheme() {
  const { theme, customTheme } = useSettingsStore.getState();
  invoke("portal_set_theme", { theme: { theme, customTheme: customTheme ?? null } }).catch(() => {});
}

const PATH_COMMANDS = new Set(["clone_repo", "create_directory", "init_repo"]);

async function expandHome(path: string): Promise<string> {
  if (path !== "~" && !path.startsWith("~/")) return path;
  try {
    return (await invoke<string>("get_home_dir")) + path.slice(1);
  } catch {
    return path;
  }
}

// Handle command messages from backend (needs frontend context for API keys, invoke)
async function handleCommand(message: Record<string, unknown>) {
  const { command, params, id, clientId } = message as {
    command: string;
    params: Record<string, unknown>;
    id: string;
    clientId?: number;
  };

  console.log("[Portal] Received command from mobile:", command, "id:", id);

  const { sendMessage } = usePortalStore.getState();

  // AI commands use this desktop's provider and key; the phone holds neither.
  const finalParams = { ...params };
  if (command === "spawn_terminal") finalParams.fromMobile = true;
  const usesDesktopAI = command === "generate_commit_message" || command === "ai_shell_command";
  if (usesDesktopAI) {
    // The project window may have saved credentials while the portal window was hidden.
    await useSettingsStore.persist.rehydrate();
    const { aiApiKey, aiProviderType, aiModel } = useSettingsStore.getState();
    if (!aiApiKey?.trim()) {
      await sendMessage({
        type: "command_response",
        id: crypto.randomUUID(),
        requestId: id,
        success: false,
        error: "No AI API key is set. Add one in Tailtop's settings on your computer.",
      });
      return;
    }
    finalParams.apiKey = aiApiKey.trim();
    finalParams.provider = aiProviderType;
    finalParams.model = aiModel;
  }

  // A phone has no file picker for the desktop's disk, so paths are typed, and
  // people type "~/Projects/app". Nothing downstream expands the tilde.
  if (PATH_COMMANDS.has(command) && typeof finalParams.path === "string") {
    finalParams.path = await expandHome(finalParams.path);
  }

  try {
    let result: unknown;
    if (command === "get_default_clone_path") {
      await useSettingsStore.persist.rehydrate();
      result = useSettingsStore.getState().defaultClonePath ?? "";
    } else if (command === "open_in_desktop_editor") {
      const { path, cwd } = finalParams;
      if (typeof path !== "string" || typeof cwd !== "string") throw new Error("Missing file or folder");
      const editor = useSettingsStore.getState().preferredEditor;
      if (editor) await openTerminalEditor(editor, path, cwd);
      else await invoke("open_file_in_editor", { path });
    } else {
      result = await invoke(command, finalParams);
    }
    console.log("[Portal] Command succeeded:", command);

    // Register repos cloned/created from mobile as projects so they appear
    // in the project list (status updates read from the projects database).
    if (command === "clone_repo" || command === "init_repo") {
      const repoPath =
        typeof result === "string"
          ? result
          : (finalParams.path as string | undefined);
      if (repoPath) {
        const name = repoPath.split("/").filter(Boolean).pop() || repoPath;
        try {
          const existing = await invoke<{ path: string }[]>("get_all_projects");
          if (existing.some((p) => p.path === repoPath)) {
            throw new Error("already registered");
          }
          await invoke("add_project", {
            project: {
              id: crypto.randomUUID(),
              name,
              path: repoPath,
              lastOpened: new Date().toISOString(),
              folders: [{ id: crypto.randomUUID(), name, path: repoPath }],
            },
          });
          console.log("[Portal] Registered project from mobile:", repoPath);
        } catch (err) {
          console.log("[Portal] Skipped project registration:", err);
        }
      }
    }

    // Auto-register mobile-spawned terminals for output forwarding
    if (command === "spawn_terminal" && typeof result === "string") {
      try {
        await invoke("portal_register_mobile_terminal", { terminalId: result, clientId });
        console.log("[Portal] Auto-registered mobile terminal for output forwarding:", result);
      } catch (err) {
        console.error("[Portal] Failed to register mobile terminal:", err);
      }
    }

    await sendMessage({
      type: "command_response",
      id: crypto.randomUUID(),
      requestId: id,
      success: true,
      result,
    });
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    if (usesDesktopAI && typeof finalParams.apiKey === "string") {
      message = message.split(finalParams.apiKey).join("[redacted]");
      if (/invalid[_ -](?:x-)?api[_ -]key|incorrect api key|authentication_error/i.test(message)) {
        message = "The AI provider rejected the desktop API key. Check the provider and key in Tailtop’s desktop settings.";
      }
    }
    console.log("[Portal] Command failed:", command, message);
    await sendMessage({
      type: "command_response",
      id: crypto.randomUUID(),
      requestId: id,
      success: false,
      error: message,
    });
  }
}

const portalFilePaths = new Set<string>();

// Handle select_project messages from backend (needs frontend to open tab)
async function handleSelectProject(message: Record<string, unknown>) {
  const { projectId } = message as { projectId: string };
  const { useProjectStore } = await import("@/stores/projectStore");
  const { projects, openTab } = useProjectStore.getState();
  const project = projects.find((p) => p.id === projectId);

  if (project) {
    openTab(project);
    // Start watching its repositories so the phone hears about file changes
    // even if this window never shows the project.
    for (const path of [project.path, ...(project.folders ?? []).map((f) => f.path)]) {
      if (getCurrentWindow().label === "main" && !portalFilePaths.has(path)) {
        portalFilePaths.add(path);
        invoke("watch_project_files", { projectPath: path }).catch(() => portalFilePaths.delete(path));
      }
      invoke("watch_repo", { repoPath: path }).catch(() => {});
    }

    const { sendMessage } = usePortalStore.getState();
    await sendMessage({
      type: "project_changed",
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      projectId,
    });
  }
}

// Setup event listeners for backend portal events
export function setupPortalEventListeners() {
  listen<{ isListening: boolean; connectedClients: number; connectedDeviceIds: string[] }>("portal-state-changed", (event) => {
    usePortalStore.getState().updateFromBackend(event.payload);
    if (!event.payload.connectedClients) {
      for (const projectPath of portalFilePaths) invoke("unwatch_project_files", { projectPath }).catch(() => {});
      portalFilePaths.clear();
    }
  });

  listen<Project>("workspace-updated", async ({ payload }) => {
    const { useProjectStore } = await import("@/stores/projectStore");
    useProjectStore.getState().updateProject(payload.id, payload);
  });

  listen<LinkedDevice[]>("portal-devices-updated", (event) => {
    usePortalStore.getState().updateFromBackend({ linkedDevices: event.payload });
  });

  // Command from a phone - needs frontend handling
  if (getCurrentWindow().label === "main") {
    getCurrentWindow().listen<Record<string, unknown>>("portal-command", (event) => {
      handleCommand(event.payload);
    });
  }

  // Select project from a phone - needs frontend to open the tab
  listen<Record<string, unknown>>("portal-select-project", (event) => {
    handleSelectProject(event.payload);
  });

  listen<{ code: string; message: string }>("portal-error", (event) => {
    console.error("[Portal] Error:", event.payload);
    usePortalStore.getState().updateFromBackend({ error: event.payload.message });
  });

  // Keep the backend's copy of the theme current, starting with the saved one.
  const sendThemeWhenReady = () => pushTheme();
  if (useSettingsStore.persist.hasHydrated()) sendThemeWhenReady();
  else useSettingsStore.persist.onFinishHydration(sendThemeWhenReady);
  useSettingsStore.subscribe((state, previous) => {
    if (state.theme !== previous.theme || state.customTheme !== previous.customTheme) pushTheme();
  });

  usePortalStore.getState().syncFromBackend();
}

// Git file change forwarding - notify phones when git files change
export function setupGitChangeForwarding() {
  if (getCurrentWindow().label !== "main") return;
  for (const [eventName, type] of [["git-files-changed", "git_files_changed"], ["fs-files-changed", "fs_files_changed"]]) {
    listen<string>(eventName, ({ payload }) => {
      const { connectedClients, sendMessage } = usePortalStore.getState();
      if (connectedClients) sendMessage({ type, id: crypto.randomUUID(), repoPath: payload });
    });
  }
}
