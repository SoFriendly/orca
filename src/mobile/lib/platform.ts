import { invoke } from "@tauri-apps/api/core";

const ua = navigator.userAgent;
// iPadOS reports itself as a Mac; touch points tell them apart.
const isIPad = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
export const isIOS = /iPhone|iPod/.test(ua) || isIPad;
export const isAndroid = /Android/.test(ua);

/** True in the phone build, where Tailtop is a remote for a desktop. */
export const isMobileApp = isIOS || isAndroid;

export function deviceName(): string {
  if (isIPad) return "iPad";
  if (isIOS) return "iPhone";
  if (isAndroid) return "Android phone";
  return "Mobile device";
}

type Impact = "light" | "medium" | "heavy";
type Notification = "success" | "warning" | "error";

// Haptics are a nicety: a device without them just stays quiet.
export const haptics = {
  impact(style: Impact = "light") {
    invoke("plugin:haptics|impact_feedback", { style }).catch(() => {});
  },
  notify(type: Notification) {
    invoke("plugin:haptics|notification_feedback", { type }).catch(() => {});
  },
  selection() {
    invoke("plugin:haptics|selection_feedback").catch(() => {});
  },
};

export function relativeTime(timestamp: number | string | undefined): string {
  if (!timestamp) return "";
  // Git timestamps arrive as epoch seconds in a string; project dates as ISO strings.
  let ms =
    typeof timestamp === "number"
      ? timestamp
      : /^\d+$/.test(timestamp)
        ? Number(timestamp)
        : new Date(timestamp).getTime();
  if (!Number.isFinite(ms)) return "";
  // Git reports seconds.
  if (ms < 10_000_000_000) ms *= 1000;
  const diff = Date.now() - ms;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d ago`;
  return new Date(ms).toLocaleDateString();
}

/**
 * Props for a button that acts without taking the keyboard away: the extra
 * keys beside a terminal, a send button beside a field.
 *
 * On iOS a tap blurs whatever has focus when its follow-up mouse events arrive,
 * and the keyboard goes with it. Cancelling `touchend` stops those events (and
 * the click), so the tap is acted on right there. A touch that scrolled is not
 * cancelable and is ignored. Mouse and keyboard users get an ordinary click.
 */
const activeTouches = new Map<number, { x: number; y: number; moved: boolean }>();

export function keyTap(action: () => void, { opensKeyboard = false } = {}) {
  const click = {
    onMouseDown: (e: { preventDefault: () => void }) => e.preventDefault(),
    onClick: action,
  };
  // WebKit opens the software keyboard from a trusted click. Focusing a
  // textarea during a cancelled touchend can leave it focused with no keyboard.
  if (opensKeyboard) return click;
  return {
    ...click,
    onTouchStart: (e: { changedTouches: { length: number; [index: number]: { identifier: number; clientX: number; clientY: number } } }) => {
      const t = e.changedTouches[0];
      if (t) activeTouches.set(t.identifier, { x: t.clientX, y: t.clientY, moved: false });
    },
    onTouchMove: (e: { changedTouches: { length: number; [index: number]: { identifier: number; clientX: number; clientY: number } } }) => {
      for (let i = 0; i < e.changedTouches.length; i++) {
        const t = e.changedTouches[i];
        const entry = activeTouches.get(t.identifier);
        if (entry && !entry.moved && Math.hypot(t.clientX - entry.x, t.clientY - entry.y) > 8) {
          entry.moved = true;
        }
      }
    },
    onTouchEnd: (e: {
      cancelable: boolean;
      preventDefault: () => void;
      changedTouches: { length: number; [index: number]: { identifier: number } };
    }) => {
      const t = e.changedTouches[0];
      const entry = t ? activeTouches.get(t.identifier) : undefined;
      if (t) activeTouches.delete(t.identifier);
      if (entry?.moved || !e.cancelable) return;
      e.preventDefault();
      action();
    },
    onTouchCancel: (e: { changedTouches: { length: number; [index: number]: { identifier: number } } }) => {
      for (let i = 0; i < e.changedTouches.length; i++) {
        activeTouches.delete(e.changedTouches[i].identifier);
      }
    },
  };
}

export interface ClipboardImage {
  base64: string;
  mime: string;
}

export async function readClipboard(): Promise<string> {
  if (isIOS) {
    const text = await invoke<string | null>("read_clipboard_text");
    return text ?? "";
  }
  return navigator.clipboard.readText();
}

export async function readClipboardImage(): Promise<ClipboardImage | null> {
  if (isIOS) {
    return invoke<ClipboardImage | null>("read_clipboard_image");
  }
  return null;
}

export async function writeClipboard(text: string): Promise<void> {
  if (isIOS) {
    await invoke("write_clipboard_text", { text });
    return;
  }
  await navigator.clipboard.writeText(text);
}
