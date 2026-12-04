import { create } from "zustand";
import { useConnectionStore, type RemoteTerminal } from "./connectionStore";

export interface MobileTerminal {
  id: string;
  title: string;
  cwd: string;
  type: "shell" | "assistant";
  /** Spawned from this phone, or a desktop terminal this phone attached to. */
  source: "mobile" | "remote";
}

type OutputListener = (chunk: Uint8Array) => void;

// Raw output lives outside React state: it arrives many times a second and
// only the terminal view (xterm) needs it. Bytes, not strings, because a
// chunk can end halfway through a UTF-8 character.
const MAX_BUFFER_BYTES = 512 * 1024;
const buffers = new Map<string, { chunks: Uint8Array[]; size: number }>();
const listeners = new Map<string, Set<OutputListener>>();

interface TerminalStore {
  terminals: MobileTerminal[];
  activeTerminalId: string | null;

  spawnTerminal: (cwd: string, command?: string, type?: "shell" | "assistant", title?: string) => Promise<string>;
  killTerminal: (terminalId: string) => Promise<void>;
  setActiveTerminal: (terminalId: string | null) => void;
  sendInput: (terminalId: string, data: string) => void;
  appendOutput: (terminalId: string, data: Uint8Array) => void;
  /** Everything buffered so far, for a view that is just mounting. */
  getOutput: (terminalId: string) => Uint8Array[];
  /** Live output from now on. Returns the unsubscribe. */
  subscribe: (terminalId: string, listener: OutputListener) => () => void;
  clearOutput: (terminalId: string) => void;
  resizeTerminal: (terminalId: string, cols: number, rows: number) => Promise<void>;
  attachRemoteTerminal: (remoteTerminal: RemoteTerminal) => void;
  detachRemoteTerminal: (terminalId: string) => void;
  /** Drop terminals that no longer exist on the desktop (exited, or closed there). */
  prune: (liveIds: Set<string>) => void;
  /** Forget everything (the desktop changed or went away). */
  reset: () => void;
}

function forget(terminalId: string) {
  buffers.delete(terminalId);
  listeners.delete(terminalId);
}

export const useTerminalStore = create<TerminalStore>((set, get) => {
  const remove = (terminalId: string) => {
    forget(terminalId);
    set((state) => {
      const terminals = state.terminals.filter((t) => t.id !== terminalId);
      return {
        terminals,
        activeTerminalId:
          state.activeTerminalId === terminalId
            ? terminals.filter((t) => t.type === "shell").pop()?.id ?? null
            : state.activeTerminalId,
      };
    });
  };

  return {
    terminals: [],
    activeTerminalId: null,

    spawnTerminal: async (cwd, command, type = "shell", title) => {
      const { invoke } = useConnectionStore.getState();
      // The desktop starts forwarding this terminal's output to us as part of
      // spawning it, so nothing printed at startup is lost.
      const terminalId = await invoke<string>("spawn_terminal", {
        shell: command || "",
        cwd,
        cols: 80,
        rows: 24,
        // Otherwise the desktop guesses from the command name, and a plain shell
        // opened from the Assistant tab would show up as a desktop shell.
        isAssistant: type === "assistant",
      });
      buffers.set(terminalId, { chunks: [], size: 0 });
      set((state) => ({
        terminals: [
          ...state.terminals,
          { id: terminalId, title: title || command || "Shell", cwd, type, source: "mobile" },
        ],
        activeTerminalId: type === "shell" ? terminalId : state.activeTerminalId,
      }));
      return terminalId;
    },

    killTerminal: async (terminalId) => {
      try {
        await useConnectionStore.getState().invoke("kill_terminal", { id: terminalId });
      } catch {
        // Already gone.
      }
      remove(terminalId);
    },

    setActiveTerminal: (terminalId) => set({ activeTerminalId: terminalId }),

    sendInput: (terminalId, data) => {
      useConnectionStore.getState().sendTerminalInput(terminalId, data);
    },

    appendOutput: (terminalId, data) => {
      let buffer = buffers.get(terminalId);
      if (!buffer) {
        buffer = { chunks: [], size: 0 };
        buffers.set(terminalId, buffer);
      }
      buffer.chunks.push(data);
      buffer.size += data.length;
      while (buffer.size > MAX_BUFFER_BYTES && buffer.chunks.length > 1) {
        buffer.size -= buffer.chunks.shift()!.length;
      }
      listeners.get(terminalId)?.forEach((listener) => listener(data));
    },

    getOutput: (terminalId) => buffers.get(terminalId)?.chunks.slice() ?? [],

    subscribe: (terminalId, listener) => {
      let set_ = listeners.get(terminalId);
      if (!set_) {
        set_ = new Set();
        listeners.set(terminalId, set_);
      }
      set_.add(listener);
      return () => listeners.get(terminalId)?.delete(listener);
    },

    clearOutput: (terminalId) => {
      buffers.set(terminalId, { chunks: [], size: 0 });
    },

    resizeTerminal: async (terminalId, cols, rows) => {
      await useConnectionStore.getState().invoke("resize_terminal", { id: terminalId, cols, rows });
    },

    attachRemoteTerminal: (remoteTerminal) => {
      if (get().terminals.some((t) => t.id === remoteTerminal.id)) {
        set({ activeTerminalId: remoteTerminal.id });
        return;
      }
      buffers.set(remoteTerminal.id, { chunks: [], size: 0 });
      // The desktop replays what the terminal has printed so far, then streams.
      useConnectionStore.getState().attachTerminal(remoteTerminal.id);
      set((state) => ({
        terminals: [
          ...state.terminals,
          {
            id: remoteTerminal.id,
            title: remoteTerminal.title || "Shell",
            cwd: remoteTerminal.cwd,
            type: "shell",
            // One a phone started (say, before this app was restarted) is ours to
            // close for good; one from the desktop's own window is only watched.
            source: remoteTerminal.spawnedByPhone ? "mobile" : "remote",
          },
        ],
        activeTerminalId: remoteTerminal.id,
      }));
    },

    // Stop watching; the terminal keeps running on the desktop.
    detachRemoteTerminal: (terminalId) => {
      useConnectionStore.getState().detachTerminal(terminalId);
      remove(terminalId);
    },

    prune: (liveIds) => {
      for (const terminal of get().terminals) {
        if (!liveIds.has(terminal.id)) remove(terminal.id);
      }
    },

    reset: () => {
      buffers.clear();
      listeners.clear();
      set({ terminals: [], activeTerminalId: null });
    },
  };
});
