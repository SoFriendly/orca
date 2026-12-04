// The phone's link to a desktop Orca. The socket itself lives in Rust
// (src-tauri/src/remote.rs); this speaks the portal protocol over it.
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface RemoteMessage {
  type: string;
  id?: string;
  [key: string]: unknown;
}

type MessageHandler = (message: RemoteMessage) => void;
type ClosedHandler = (reason: string) => void;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

// Most commands answer in well under a second; these wait on the network or a model.
const SLOW_COMMANDS: Record<string, number> = {
  clone_repo: 10 * 60_000,
  pull_remote: 3 * 60_000,
  push_remote: 3 * 60_000,
  fetch_remote: 3 * 60_000,
  publish_branch: 3 * 60_000,
  generate_commit_message: 2 * 60_000,
  ai_shell_command: 3 * 60_000,
  install_assistant: 10 * 60_000,
};
const DEFAULT_TIMEOUT = 30_000;

export const newId = () => crypto.randomUUID();

const messageHandlers = new Set<MessageHandler>();
const closedHandlers = new Set<ClosedHandler>();
const pending = new Map<string, Pending>();
let generation = 0;
let open = false;
let listening: Promise<unknown> | null = null;

function failPending(reason: string) {
  for (const p of pending.values()) {
    clearTimeout(p.timer);
    p.reject(new Error(reason));
  }
  pending.clear();
}

function ensureListening() {
  listening ??= Promise.all([
    listen<RemoteMessage>("remote-message", ({ payload }) => {
      if (payload.type === "command_response") {
        const p = pending.get(payload.requestId as string);
        if (p) {
          pending.delete(payload.requestId as string);
          clearTimeout(p.timer);
          if (payload.success) p.resolve(payload.result);
          else p.reject(new Error((payload.error as string) || "Command failed"));
        }
        return;
      }
      messageHandlers.forEach((h) => h(payload));
    }),
    listen<{ generation: number; reason: string }>("remote-closed", ({ payload }) => {
      if (payload.generation !== generation) return;
      open = false;
      failPending("Connection lost");
      closedHandlers.forEach((h) => h(payload.reason));
    }),
  ]);
  return listening;
}

export const remote = {
  /** Open the socket. Rejects with a readable message when the desktop can't be reached. */
  async connect(host: string, port: number): Promise<void> {
    await ensureListening();
    open = false;
    failPending("Reconnecting");
    try {
      generation = await tauriInvoke<number>("remote_connect", { host, port });
      open = true;
    } catch (err) {
      throw new Error(typeof err === "string" ? err : err instanceof Error ? err.message : "Connection failed");
    }
  },

  /** Close on purpose; closed handlers are not called. */
  disconnect() {
    open = false;
    generation = -1;
    failPending("Disconnected");
    tauriInvoke("remote_disconnect").catch(() => {});
  },

  get isOpen() {
    return open;
  },

  send(message: Record<string, unknown>): Promise<void> {
    return tauriInvoke("remote_send", {
      message: { id: newId(), timestamp: Date.now(), ...message },
    });
  },

  /** Run a desktop command (the same names the desktop frontend invokes) and await its result. */
  invoke<T>(command: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!open) return Promise.reject(new Error("Not connected to a desktop"));
    const id = newId();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("The desktop took too long to answer"));
      }, SLOW_COMMANDS[command] ?? DEFAULT_TIMEOUT);
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      remote.send({ type: "command", id, command, params }).catch((err) => {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error(typeof err === "string" ? err : "Not connected to a desktop"));
      });
    });
  },

  /** Wait for the next message of one type (pairing and resume replies). */
  waitFor(type: string, timeoutMs = 10_000): Promise<RemoteMessage> {
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        messageHandlers.delete(onMessage);
        closedHandlers.delete(onClosed);
      };
      const onMessage: MessageHandler = (m) => {
        if (m.type !== type) return;
        done();
        resolve(m);
      };
      const onClosed: ClosedHandler = () => {
        done();
        reject(new Error("Connection lost"));
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error("The desktop did not answer"));
      }, timeoutMs);
      messageHandlers.add(onMessage);
      closedHandlers.add(onClosed);
    });
  },

  onMessage(handler: MessageHandler): () => void {
    messageHandlers.add(handler);
    return () => messageHandlers.delete(handler);
  },

  onClosed(handler: ClosedHandler): () => void {
    closedHandlers.add(handler);
    return () => closedHandlers.delete(handler);
  },
};

export function base64ToBytes(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
