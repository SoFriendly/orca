import { create } from "zustand";
import { useConnectionStore } from "./connectionStore";

type OutputListener = (chunk: Uint8Array) => void;
export type AttachInfo = { cols: number; rows: number; alternateScreen?: boolean; mouseModes?: string };
type AttachListener = (info: AttachInfo) => void;

// Raw output lives outside React state: it arrives many times a second and
// only the terminal view (xterm) needs it. Bytes, not strings, because a
// chunk can end halfway through a UTF-8 character.
const MAX_BUFFER_BYTES = 1024 * 1024;
const buffers = new Map<string, { chunks: Uint8Array[]; size: number }>();
const sizes = new Map<string, { cols: number; rows: number }>();
const listeners = new Map<string, Set<OutputListener>>();
const attachListeners = new Map<string, Set<AttachListener>>();

interface TerminalStore {
  spawnTerminal: (cwd: string, command?: string, type?: "shell" | "assistant", title?: string) => Promise<string>;
  killTerminal: (terminalId: string) => Promise<void>;
  renameTerminal: (terminalId: string, title: string) => Promise<void>;
  sendInput: (terminalId: string, data: string, reply?: boolean, encoding?: "base64") => void;
  appendOutput: (terminalId: string, data: Uint8Array) => void;
  /** Everything buffered so far, for a view that is just mounting. */
  getOutput: (terminalId: string) => Uint8Array[];
  /** Live output from now on. Returns the unsubscribe. */
  subscribe: (terminalId: string, listener: OutputListener) => () => void;
  /** Fired right after all replay chunks for an attach_terminal have been delivered. */
  onAttached: (terminalId: string, listener: AttachListener) => () => void;
  notifyAttached: (terminalId: string, info: AttachInfo) => void;
  clearOutput: (terminalId: string) => void;
  resizeTerminal: (terminalId: string, cols: number, rows: number) => Promise<void>;
  /** Drop terminals that no longer exist on the desktop (exited, or closed there). */
  prune: (liveIds: Set<string>) => void;
  /** Forget everything (the desktop changed or went away). */
  reset: () => void;
}

function forget(terminalId: string) {
  buffers.delete(terminalId);
  sizes.delete(terminalId);
  listeners.delete(terminalId);
  attachListeners.delete(terminalId);
}

export const useTerminalStore = create<TerminalStore>(() => ({
  spawnTerminal: async (cwd, command, type = "shell", title) => {
    const { invoke, activeProject, requestStatus } = useConnectionStore.getState();
    // The desktop starts forwarding this terminal's output to us as part of
    // spawning it, so nothing printed at startup is lost.
    const terminalId = await invoke<string>("spawn_terminal", {
      shell: command || "",
      cwd,
      cols: 80,
      rows: 24,
      projectId: activeProject?.id,
      title,
      isAssistant: type === "assistant",
    });
    requestStatus();
    return terminalId;
  },

  killTerminal: async (terminalId) => {
    const { invoke, requestStatus } = useConnectionStore.getState();
    await invoke("kill_terminal", { id: terminalId });
    requestStatus();
  },

  renameTerminal: async (terminalId, title) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    // Update locally right away so the tab reflects the new name without waiting for status_update.
    useConnectionStore.setState((state) => ({
      remoteTerminals: state.remoteTerminals.map((t) =>
        t.id === terminalId ? { ...t, title: trimmed } : t
      ),
    }));
    const { invoke, requestStatus } = useConnectionStore.getState();
    await invoke("rename_terminal", { id: terminalId, title: trimmed });
    requestStatus();
  },

  sendInput: (terminalId, data, reply, encoding) => {
    useConnectionStore.getState().sendTerminalInput(terminalId, data, sizes.get(terminalId), reply, encoding);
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

  onAttached: (terminalId, listener) => {
    let set_ = attachListeners.get(terminalId);
    if (!set_) {
      set_ = new Set();
      attachListeners.set(terminalId, set_);
    }
    set_.add(listener);
    return () => attachListeners.get(terminalId)?.delete(listener);
  },

  notifyAttached: (terminalId, info) => {
    attachListeners.get(terminalId)?.forEach((listener) => listener(info));
  },

  clearOutput: (terminalId) => {
    buffers.set(terminalId, { chunks: [], size: 0 });
  },

  resizeTerminal: (terminalId, cols, rows) => {
    sizes.set(terminalId, { cols, rows });
    return useConnectionStore.getState().sendTerminalSize(terminalId, cols, rows);
  },

  prune: (liveIds) => {
    for (const id of buffers.keys()) {
      if (!liveIds.has(id)) forget(id);
    }
  },

  reset: () => {
    buffers.clear();
    sizes.clear();
    listeners.clear();
    attachListeners.clear();
  },
}));
