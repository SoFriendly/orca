import { create } from "zustand";
import { persist } from "zustand/middleware";
import { remote, base64ToBytes, type RemoteMessage } from "../lib/remote";
import { deviceName } from "../lib/platform";

/** A desktop Orca this phone has paired with. */
export interface LinkedPortal {
  id: string;
  name: string;
  /** Tailscale IP or MagicDNS name. */
  host: string;
  port: number;
  /** Stands in for the passphrase on every later connection. */
  sessionToken: string;
  pairedAt: number;
  lastSeen: number;
  isOnline: boolean;
}

export interface ProjectFolder {
  id: string;
  name: string;
  path: string;
}

export interface DesktopProject {
  id: string;
  name: string;
  path: string;
  lastOpened?: string;
  folders?: ProjectFolder[];
}

export interface RemoteTerminal {
  id: string;
  title: string;
  cwd: string;
  type: "shell" | "assistant";
  /** Started from a phone (this one or another): closing it ends it, since the desktop has no window for it. */
  spawnedByPhone?: boolean;
}

export interface PairingTarget {
  host: string;
  port: number;
  passphrase: string;
  desktopName?: string;
}

export const DEFAULT_PORT = 47821;

export type ConnectionStatus = "disconnected" | "connecting" | "pairing" | "connected";

interface ConnectionStore {
  status: ConnectionStatus;
  error: string | null;
  /** The active desktop turned this phone away: it was unlinked there, or the passphrase changed. */
  needsPairing: boolean;
  desktopDeviceName: string | null;
  /** This phone's id on the desktop's linked-devices list; kept across re-pairing. */
  deviceId: string;
  linkedPortals: LinkedPortal[];
  activePortalId: string | null;
  availableProjects: DesktopProject[];
  activeProject: DesktopProject | null;
  remoteTerminals: RemoteTerminal[];
  hasReceivedInitialStatus: boolean;

  connect: () => Promise<void>;
  disconnect: () => void;
  pair: (target: PairingTarget) => Promise<void>;
  pairFromQR: (qrData: string) => Promise<void>;
  removePortal: (portalId: string) => void;
  selectPortal: (portalId: string) => Promise<void>;
  setActiveProject: (project: DesktopProject | null) => void;
  selectProject: (projectId: string) => void;
  selectProjectByPath: (path: string) => Promise<DesktopProject | null>;
  requestStatus: () => void;
  ensureConnected: () => void;
  invoke: <T>(command: string, params?: Record<string, unknown>) => Promise<T>;
  sendTerminalInput: (terminalId: string, data: string) => void;
  attachTerminal: (terminalId: string, replay?: boolean) => void;
  detachTerminal: (terminalId: string) => void;
}

// Reconnection belongs to the store: a bare socket is useless until
// resume_session has been answered, and connect() does both.
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let autoReconnect = true;

function cancelReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function scheduleReconnect() {
  if (reconnectTimer || !autoReconnect) return;
  const delay = Math.min(2000 * 2 ** reconnectAttempt, 30_000);
  reconnectAttempt++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    const state = useConnectionStore.getState();
    if (state.status === "disconnected" && state.activePortalId) state.connect();
  }, delay);
}

const errorMessage = (err: unknown, fallback: string) =>
  err instanceof Error ? err.message : typeof err === "string" ? err : fallback;

/** Accepts "host", "host:port" or a ws:// URL. */
export function parseAddress(input: string): { host: string; port: number } | null {
  let text = input.trim().replace(/^wss?:\/\//i, "").replace(/\/.*$/, "");
  if (!text) return null;
  let port = DEFAULT_PORT;
  // Leave bare IPv6 addresses alone: only a single colon separates a port.
  const match = text.match(/^(\[[^\]]+\]|[^:]+):(\d{2,5})$/);
  if (match) {
    text = match[1];
    port = Number(match[2]);
  }
  text = text.replace(/^\[|\]$/g, "");
  if (!text || port < 1 || port > 65535) return null;
  return { host: text, port };
}

export function parseQR(qrData: string): PairingTarget {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(qrData);
  } catch {
    throw new Error("That is not an Orca pairing code");
  }
  if (data.type !== "orca-portal" || typeof data.passphrase !== "string") {
    throw new Error("That is not an Orca pairing code");
  }
  if (typeof data.host !== "string" || !data.host) {
    throw new Error("This code is from an older Orca. Update Orca on the desktop and try again.");
  }
  return {
    host: data.host,
    port: typeof data.port === "number" ? data.port : DEFAULT_PORT,
    passphrase: data.passphrase,
    desktopName: typeof data.desktopName === "string" ? data.desktopName : undefined,
  };
}

export const useConnectionStore = create<ConnectionStore>()(
  persist(
    (set, get) => ({
      status: "disconnected",
      error: null,
      needsPairing: false,
      desktopDeviceName: null,
      deviceId: crypto.randomUUID(),
      linkedPortals: [],
      activePortalId: null,
      availableProjects: [],
      activeProject: null,
      remoteTerminals: [],
      hasReceivedInitialStatus: false,

      connect: async () => {
        const { activePortalId, linkedPortals, status } = get();
        const portal = linkedPortals.find((p) => p.id === activePortalId);
        if (!portal) return;
        if (status !== "disconnected") return;

        autoReconnect = true;
        cancelReconnect();
        set({ status: "connecting", error: null, needsPairing: false, hasReceivedInitialStatus: false });

        try {
          await remote.connect(portal.host, portal.port);
        } catch (err) {
          set({ status: "disconnected", error: errorMessage(err, "Connection failed") });
          // Desktop asleep, Tailscale off, network switch: keep trying.
          scheduleReconnect();
          return;
        }

        try {
          const reply = remote.waitFor("resume_response");
          await remote.send({ type: "resume_session", sessionToken: portal.sessionToken });
          const response = await reply;
          if (!response.success) {
            // Unlinked from the desktop, or its passphrase was regenerated.
            // Retrying can't fix that, so stop and say so.
            autoReconnect = false;
            remote.disconnect();
            set((state) => ({
              status: "disconnected",
              needsPairing: true,
              error: (response.error as string) || "This desktop no longer recognises this device",
              linkedPortals: state.linkedPortals.map((p) =>
                p.id === portal.id ? { ...p, isOnline: false } : p
              ),
            }));
            return;
          }
          reconnectAttempt = 0;
          const name = (response.desktopDeviceName as string) || portal.name;
          set((state) => ({
            status: "connected",
            desktopDeviceName: name,
            linkedPortals: state.linkedPortals.map((p) =>
              p.id === portal.id ? { ...p, name, isOnline: true, lastSeen: Date.now() } : p
            ),
          }));
          get().requestStatus();
        } catch (err) {
          remote.disconnect();
          set({ status: "disconnected", error: errorMessage(err, "Connection failed") });
          scheduleReconnect();
        }
      },

      disconnect: () => {
        autoReconnect = false;
        cancelReconnect();
        reconnectAttempt = 0;
        remote.disconnect();
        set((state) => ({
          status: "disconnected",
          activeProject: null,
          availableProjects: [],
          remoteTerminals: [],
          linkedPortals: state.linkedPortals.map((p) => ({ ...p, isOnline: false })),
        }));
      },

      pair: async (target) => {
        autoReconnect = false;
        cancelReconnect();
        remote.disconnect();
        set({ status: "pairing", error: null, needsPairing: false });
        try {
          await remote.connect(target.host, target.port);
          const reply = remote.waitFor("pair_response");
          await remote.send({
            type: "register_mobile",
            deviceName: deviceName(),
            deviceId: get().deviceId,
            pairingPassphrase: target.passphrase,
          });
          const response = await reply;
          if (!response.success || typeof response.sessionToken !== "string") {
            throw new Error((response.error as string) || "Pairing failed");
          }
          const id = (response.desktopDeviceId as string) || `${target.host}:${target.port}`;
          const name = (response.desktopDeviceName as string) || target.desktopName || "Desktop";
          const portal: LinkedPortal = {
            id,
            name,
            host: target.host,
            port: target.port,
            sessionToken: response.sessionToken,
            pairedAt: Date.now(),
            lastSeen: Date.now(),
            isOnline: true,
          };
          autoReconnect = true;
          reconnectAttempt = 0;
          set((state) => ({
            status: "connected",
            error: null,
            desktopDeviceName: name,
            activePortalId: id,
            activeProject: null,
            hasReceivedInitialStatus: false,
            linkedPortals: [
              ...state.linkedPortals
                .filter((p) => p.id !== id)
                .map((p) => ({ ...p, isOnline: false })),
              portal,
            ],
          }));
          get().requestStatus();
        } catch (err) {
          remote.disconnect();
          const message = errorMessage(err, "Pairing failed");
          set({ status: "disconnected", error: message });
          throw new Error(message);
        }
      },

      pairFromQR: async (qrData) => {
        let target: PairingTarget;
        try {
          target = parseQR(qrData);
        } catch (err) {
          set({ error: errorMessage(err, "Invalid QR code") });
          throw err;
        }
        await get().pair(target);
      },

      removePortal: (portalId) => {
        const wasActive = get().activePortalId === portalId;
        if (wasActive) get().disconnect();
        set((state) => ({
          linkedPortals: state.linkedPortals.filter((p) => p.id !== portalId),
          activePortalId: wasActive ? null : state.activePortalId,
          desktopDeviceName: wasActive ? null : state.desktopDeviceName,
          error: wasActive ? null : state.error,
          needsPairing: wasActive ? false : state.needsPairing,
        }));
      },

      selectPortal: async (portalId) => {
        const portal = get().linkedPortals.find((p) => p.id === portalId);
        if (!portal) throw new Error("Desktop not found");
        get().disconnect();
        set({ activePortalId: portalId, desktopDeviceName: portal.name, needsPairing: false });
        await get().connect();
        const { status, error } = get();
        if (status !== "connected") throw new Error(error || "Could not connect");
      },

      setActiveProject: (project) => set({ activeProject: project }),

      selectProject: (projectId) => {
        const project = get().availableProjects.find((p) => p.id === projectId);
        if (project) set({ activeProject: project });
        // The desktop follows along by opening the same project tab.
        remote.send({ type: "select_project", projectId }).catch(() => {});
      },

      selectProjectByPath: async (path) => {
        // A repo that was just cloned or created isn't in availableProjects until
        // the next status update, which would race opening it.
        const projects = await get().invoke<DesktopProject[]>("get_all_projects");
        set({ availableProjects: projects });
        const project = projects.find((p) => p.path === path) ?? null;
        if (project) get().selectProject(project.id);
        return project;
      },

      requestStatus: () => {
        if (get().status !== "connected") return;
        remote.send({ type: "request_status" }).catch(() => {});
      },

      // The OS suspends the app in the background and the socket dies with it,
      // sometimes without a close event. Called when the app comes forward.
      ensureConnected: () => {
        const { status, activePortalId } = get();
        if (!activePortalId || !autoReconnect) return;
        if (status === "connecting" || status === "pairing") return;
        if (status === "connected" && remote.isOpen) {
          get().requestStatus();
          return;
        }
        cancelReconnect();
        reconnectAttempt = 0;
        set({ status: "disconnected" });
        get().connect();
      },

      invoke: <T,>(command: string, params: Record<string, unknown> = {}) =>
        remote.invoke<T>(command, params),

      sendTerminalInput: (terminalId, data) => {
        remote.send({ type: "terminal_input", terminalId, data }).catch(() => {});
      },

      attachTerminal: (terminalId, replay = true) => {
        remote.send({ type: "attach_terminal", terminalId, replay }).catch(() => {});
      },

      detachTerminal: (terminalId) => {
        remote.send({ type: "detach_terminal", terminalId }).catch(() => {});
      },
    }),
    {
      name: "orca-mobile-connection",
      partialize: (state) => ({
        deviceId: state.deviceId,
        desktopDeviceName: state.desktopDeviceName,
        linkedPortals: state.linkedPortals.map((p) => ({ ...p, isOnline: false })),
        activePortalId: state.activePortalId,
      }),
    }
  )
);

function handleMessage(message: RemoteMessage) {
  const { getState: get, setState: set } = useConnectionStore;
  switch (message.type) {
    case "status_update": {
      const projects = (message.projects as DesktopProject[]) || [];
      const terminals = (message.terminals as RemoteTerminal[]) || [];
      const activeId = message.activeProjectId as string | undefined;
      set((state) => ({
        availableProjects: projects,
        remoteTerminals: terminals,
        hasReceivedInitialStatus: true,
        error: null,
        activeProject:
          (activeId && projects.find((p) => p.id === activeId)) ||
          // Keep the open project, refreshed, unless the desktop removed it.
          (state.activeProject &&
            (projects.find((p) => p.id === state.activeProject!.id) ?? state.activeProject)),
        linkedPortals: state.linkedPortals.map((p) =>
          p.id === state.activePortalId ? { ...p, isOnline: true, lastSeen: Date.now() } : p
        ),
      }));
      import("./terminalStore").then(({ useTerminalStore }) => {
        useTerminalStore.getState().prune(new Set(terminals.map((t) => t.id)));
      });
      if (typeof message.theme === "string") {
        import("./themeStore").then(({ useThemeStore }) => {
          const { syncWithDesktop, syncFromDesktop } = useThemeStore.getState();
          if (syncWithDesktop) {
            syncFromDesktop(message.theme as string, message.customTheme as never);
          }
        });
      }
      break;
    }

    case "project_changed": {
      const project = get().availableProjects.find((p) => p.id === message.projectId);
      if (project) set({ activeProject: project });
      break;
    }

    case "terminal_output": {
      const data = message.data as string;
      const bytes =
        message.encoding === "base64" ? base64ToBytes(data) : new TextEncoder().encode(data);
      import("./terminalStore").then(({ useTerminalStore }) => {
        useTerminalStore.getState().appendOutput(message.terminalId as string, bytes);
      });
      break;
    }

    case "git_files_changed": {
      const project = get().activeProject;
      const repoPath = message.repoPath as string;
      const paths = project ? [project.path, ...(project.folders ?? []).map((f) => f.path)] : [];
      if (paths.includes(repoPath)) {
        import("./gitStore").then(({ useGitStore }) => {
          useGitStore.getState().refresh(repoPath, { quiet: true });
        });
      }
      break;
    }

    case "error":
      set({ error: (message.message as string) || "The desktop reported an error" });
      break;
  }
}

/** Wire the store to the socket. Call once at startup. */
export function initConnection() {
  remote.onMessage(handleMessage);
  remote.onClosed(() => {
    useConnectionStore.setState((state) => ({
      status: "disconnected",
      linkedPortals: state.linkedPortals.map((p) =>
        p.id === state.activePortalId ? { ...p, isOnline: false } : p
      ),
    }));
    scheduleReconnect();
  });

  const tryConnect = () => {
    const state = useConnectionStore.getState();
    if (state.activePortalId && state.status === "disconnected") state.connect();
  };
  if (useConnectionStore.persist.hasHydrated()) tryConnect();
  else useConnectionStore.persist.onFinishHydration(tryConnect);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") useConnectionStore.getState().ensureConnected();
  });
}
