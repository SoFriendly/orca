import type { TerminalSession } from "@/lib/terminalSessions";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { remote, base64ToBytes, type RemoteMessage } from "../lib/remote";
import { deviceName } from "../lib/platform";

/** A desktop Tailtop this phone has paired with. */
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
  /** True while auto-reconnect is actively retrying a brief drop (suppresses the error screen). */
  reconnecting: boolean;
  error: string | null;
  /** The active desktop turned this phone away: it was unlinked there, or the passphrase changed. */
  needsPairing: boolean;
  desktopDeviceName: string | null;
  macDesktop: boolean;
  /** This phone's id on the desktop's linked-devices list; kept across re-pairing. */
  deviceId: string;
  linkedPortals: LinkedPortal[];
  activePortalId: string | null;
  availableProjects: DesktopProject[];
  activeProject: DesktopProject | null;
  /** Projects opened in this session (persisted per desktop) for fast multi-project switching. */
  openProjects: DesktopProject[];
  activeProjectByPortal: Record<string, DesktopProject>;
  openProjectsByPortal: Record<string, DesktopProject[]>;
  remoteTerminals: TerminalSession[];
  hasReceivedInitialStatus: boolean;

  connect: () => Promise<void>;
  disconnect: () => void;
  pair: (target: PairingTarget) => Promise<void>;
  pairFromQR: (qrData: string) => Promise<void>;
  removePortal: (portalId: string) => void;
  selectPortal: (portalId: string) => Promise<void>;
  setActiveProject: (project: DesktopProject | null) => void;
  selectProject: (projectId: string) => void;
  openProject: (project: DesktopProject) => void;
  closeProject: (projectId: string) => void;
  selectProjectByPath: (path: string) => Promise<DesktopProject | null>;
  requestStatus: () => void;
  ensureConnected: () => void;
  invoke: <T>(command: string, params?: Record<string, unknown>) => Promise<T>;
  sendTerminalInput: (terminalId: string, data: string, size?: { cols: number; rows: number }, reply?: boolean, encoding?: "base64") => void;
  sendTerminalSize: (terminalId: string, cols: number, rows: number) => Promise<void>;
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
  const delay = reconnectAttempt === 0 ? 350 : Math.min(1500 * 2 ** (reconnectAttempt - 1), 30_000);
  reconnectAttempt++;
  const keepQuiet = reconnectAttempt <= 3;
  useConnectionStore.setState({ reconnecting: keepQuiet });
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
    throw new Error("That is not an Tailtop pairing code");
  }
  if (data.type !== "orca-portal" || typeof data.passphrase !== "string") {
    throw new Error("That is not an Tailtop pairing code");
  }
  if (typeof data.host !== "string" || !data.host) {
    throw new Error("This code is from an older Tailtop. Update Tailtop on the desktop and try again.");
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
      reconnecting: false,
      error: null,
      needsPairing: false,
      desktopDeviceName: null,
      macDesktop: false,
      deviceId: crypto.randomUUID(),
      linkedPortals: [],
      activePortalId: null,
      availableProjects: [],
      activeProject: null,
      openProjects: [],
      activeProjectByPortal: {},
      openProjectsByPortal: {},
      remoteTerminals: [],
      hasReceivedInitialStatus: false,

      connect: async () => {
        const { activePortalId, linkedPortals, status } = get();
        const portal = linkedPortals.find((p) => p.id === activePortalId);
        if (!portal) return;
        if (status !== "disconnected") return;

        autoReconnect = true;
        cancelReconnect();
        set({ status: "connecting", reconnecting: true, error: null, needsPairing: false, hasReceivedInitialStatus: false, macDesktop: false, remoteTerminals: [] });

        try {
          await remote.connect(portal.host, portal.port);
        } catch (err) {
          set({ status: "disconnected", reconnecting: autoReconnect && reconnectAttempt < 3, error: errorMessage(err, "Connection failed") });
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
              reconnecting: false,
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
            reconnecting: false,
            desktopDeviceName: name,
            linkedPortals: state.linkedPortals.map((p) =>
              p.id === portal.id ? { ...p, name, isOnline: true, lastSeen: Date.now() } : p
            ),
          }));
          get().requestStatus();
        } catch (err) {
          remote.disconnect();
          set({ status: "disconnected", reconnecting: autoReconnect && reconnectAttempt < 3, error: errorMessage(err, "Connection failed") });
          scheduleReconnect();
        }
      },

      disconnect: () => {
        autoReconnect = false;
        cancelReconnect();
        reconnectAttempt = 0;
        watchedProjectKey = "";
        remote.disconnect();
        set((state) => ({
          status: "disconnected",
          reconnecting: false,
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
        set({ status: "pairing", error: null, needsPairing: false, hasReceivedInitialStatus: false, macDesktop: false, remoteTerminals: [] });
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
          watchedProjectKey = "";
          set((state) => {
            const savedOpen = state.openProjectsByPortal[id] ?? [];
            const savedActive = state.activeProjectByPortal[id] ?? savedOpen[0] ?? null;
            return {
              status: "connected",
              error: null,
              desktopDeviceName: name,
              activePortalId: id,
              activeProject: savedActive,
              openProjects: savedOpen,
              hasReceivedInitialStatus: false,
              linkedPortals: [
                ...state.linkedPortals
                  .filter((p) => p.id !== id)
                  .map((p) => ({ ...p, isOnline: false })),
                portal,
              ],
            };
          });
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
        set((state) => {
          const { [portalId]: _removedActive, ...activeProjectByPortal } = state.activeProjectByPortal;
          const { [portalId]: _removedOpen, ...openProjectsByPortal } = state.openProjectsByPortal;
          return {
            linkedPortals: state.linkedPortals.filter((p) => p.id !== portalId),
            activePortalId: wasActive ? null : state.activePortalId,
            desktopDeviceName: wasActive ? null : state.desktopDeviceName,
            activeProject: wasActive ? null : state.activeProject,
            openProjects: wasActive ? [] : state.openProjects,
            activeProjectByPortal,
            openProjectsByPortal,
            error: wasActive ? null : state.error,
            needsPairing: wasActive ? false : state.needsPairing,
          };
        });
      },

      selectPortal: async (portalId) => {
        const portal = get().linkedPortals.find((p) => p.id === portalId);
        if (!portal) throw new Error("Desktop not found");
        get().disconnect();
        import("./terminalStore").then(({ useTerminalStore }) => useTerminalStore.getState().reset()).catch(() => {});
        import("./gitStore").then(({ useGitStore }) => useGitStore.getState().reset(true)).catch(() => {});
        const savedOpen = get().openProjectsByPortal[portalId] ?? [];
        const savedActive = get().activeProjectByPortal[portalId] ?? savedOpen[0] ?? null;
        set({
          activePortalId: portalId,
          desktopDeviceName: portal.name,
          activeProject: savedActive,
          openProjects: savedOpen,
          hasReceivedInitialStatus: false,
          needsPairing: false,
          error: null,
        });
        await get().connect();
        const { status, error } = get();
        if (status !== "connected") throw new Error(error || "Could not connect");
      },

      setActiveProject: (project) =>
        set((state) => {
          const portalId = state.activePortalId;
          if (!portalId) return { activeProject: project };
          if (!project) {
            const { [portalId]: _drop, ...rest } = state.activeProjectByPortal;
            return { activeProject: null, activeProjectByPortal: rest };
          }
          const openProjects = state.openProjects.some((p) => p.id === project.id)
            ? state.openProjects.map((p) => (p.id === project.id ? project : p))
            : [project, ...state.openProjects];
          return {
            activeProject: project,
            openProjects,
            activeProjectByPortal: { ...state.activeProjectByPortal, [portalId]: project },
            openProjectsByPortal: { ...state.openProjectsByPortal, [portalId]: openProjects },
          };
        }),

      openProject: (project) => {
        get().setActiveProject(project);
        // The desktop follows along by opening the same project tab and watching its git repo.
        remote.send({ type: "select_project", projectId: project.id }).catch(() => {});
      },

      selectProject: (projectId) => {
        const project =
          get().availableProjects.find((p) => p.id === projectId) ??
          get().openProjects.find((p) => p.id === projectId);
        if (project) get().openProject(project);
        else remote.send({ type: "select_project", projectId }).catch(() => {});
      },

      closeProject: (projectId) => {
        set((state) => {
          const openProjects = state.openProjects.filter((p) => p.id !== projectId);
          const nextActive =
            state.activeProject?.id === projectId ? (openProjects[0] ?? null) : state.activeProject;
          const portalId = state.activePortalId;
          const nextActiveByPortal = { ...state.activeProjectByPortal };
          if (portalId) {
            if (nextActive) nextActiveByPortal[portalId] = nextActive;
            else delete nextActiveByPortal[portalId];
          }
          return {
            openProjects,
            activeProject: nextActive,
            activeProjectByPortal: nextActiveByPortal,
            openProjectsByPortal: portalId
              ? { ...state.openProjectsByPortal, [portalId]: openProjects }
              : state.openProjectsByPortal,
          };
        });
        const next = get().activeProject;
        if (next) {
          remote.send({ type: "select_project", projectId: next.id }).catch(() => {});
        }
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
        set({ status: "disconnected", reconnecting: true });
        get().connect();
      },

      invoke: <T,>(command: string, params: Record<string, unknown> = {}) =>
        remote.invoke<T>(command, params),

      sendTerminalInput: (terminalId, data, size, reply, encoding) => {
        remote.send({ type: "terminal_input", terminalId, data, ...size, reply, encoding }).catch(() => {});
      },

      sendTerminalSize: (terminalId, cols, rows) => remote.send({ type: "terminal_resize", terminalId, cols, rows }),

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
        activeProjectByPortal: state.activeProjectByPortal,
        openProjectsByPortal: state.openProjectsByPortal,
      }),
      merge: (persisted, current) => {
        const data = (persisted as Partial<ConnectionStore>) ?? {};
        const portalId = data.activePortalId ?? current.activePortalId;
        const openByPortal = data.openProjectsByPortal ?? {};
        const activeByPortal = data.activeProjectByPortal ?? {};
        const openProjects = portalId ? (openByPortal[portalId] ?? []) : [];
        const activeProject = portalId ? (activeByPortal[portalId] ?? openProjects[0] ?? null) : null;
        return {
          ...current,
          ...data,
          openProjects,
          activeProject,
        };
      },
    }
  )
);

let watchedProjectKey = "";

function handleMessage(message: RemoteMessage) {
  const { getState: get, setState: set } = useConnectionStore;
  switch (message.type) {
    case "status_update": {
      const projects = (message.projects as DesktopProject[]) || [];
      const terminals = (message.terminals as TerminalSession[]) || [];
      const activeId = message.activeProjectId as string | undefined;
      const byId = new Map(projects.map((p) => [p.id, p]));
      set((state) => {
        const portalId = state.activePortalId;
        const savedOpen = (portalId ? state.openProjectsByPortal[portalId] : undefined) ?? state.openProjects;
        const reconciledOpen: DesktopProject[] = [];
        const seen = new Set<string>();
        for (const p of savedOpen) {
          const fresh = byId.get(p.id);
          if (fresh && !seen.has(fresh.id)) {
            seen.add(fresh.id);
            reconciledOpen.push(fresh);
          }
        }
        const savedActiveId = state.activeProject?.id ?? (portalId ? state.activeProjectByPortal[portalId]?.id : undefined);
        const resolvedActive =
          (savedActiveId ? byId.get(savedActiveId) : undefined) ??
          (activeId ? byId.get(activeId) : undefined) ??
          reconciledOpen[0] ??
          null;
        if (resolvedActive && !seen.has(resolvedActive.id)) {
          reconciledOpen.unshift(resolvedActive);
        }
        const nextActiveByPortal = { ...state.activeProjectByPortal };
        if (portalId) {
          if (resolvedActive) nextActiveByPortal[portalId] = resolvedActive;
          else delete nextActiveByPortal[portalId];
        }
        return {
          availableProjects: projects,
          macDesktop: message.macDesktop === true,
          remoteTerminals: terminals,
          hasReceivedInitialStatus: true,
          error: null,
          activeProject: resolvedActive,
          openProjects: reconciledOpen,
          activeProjectByPortal: nextActiveByPortal,
          openProjectsByPortal: portalId
            ? { ...state.openProjectsByPortal, [portalId]: reconciledOpen }
            : state.openProjectsByPortal,
          linkedPortals: state.linkedPortals.map((p) =>
            p.id === state.activePortalId ? { ...p, isOnline: true, lastSeen: Date.now() } : p
          ),
        };
      });
      // Tell the desktop to watch the restored project so git_files_changed events arrive right away.
      const current = get();
      const watchKey = JSON.stringify([current.activePortalId, current.activeProject?.id, current.activeProject?.folders?.map((f) => f.path)]);
      if (current.activeProject && watchKey !== watchedProjectKey) {
        watchedProjectKey = watchKey;
        remote.send({ type: "select_project", projectId: current.activeProject.id }).catch(() => {});
      }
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
      // Another phone (or a late acknowledgement) may refer to a different project.
      if (get().activeProject) break;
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

    case "attach_terminal_response": {
      const terminalId = message.terminalId as string;
      const { cols, rows } = message;
      if (message.success && typeof cols === "number" && typeof rows === "number") {
        import("./terminalStore").then(({ useTerminalStore }) => {
          useTerminalStore.getState().notifyAttached(terminalId, {
            cols, rows, alternateScreen: message.alternateScreen === true,
            mouseModes: typeof message.mouseModes === "string" ? message.mouseModes : undefined,
          });
        });
      }
      break;
    }

    case "fs_files_changed":
    case "git_files_changed": {
      const project = get().activeProject;
      const repoPath = message.repoPath as string;
      if (project?.path === repoPath) {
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
    watchedProjectKey = "";
    useConnectionStore.setState((state) => ({
      status: "disconnected",
      reconnecting: autoReconnect && !!state.activePortalId && !state.needsPairing,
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
