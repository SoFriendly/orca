import { invoke } from "@tauri-apps/api/core";

const ua = navigator.userAgent;
// iPadOS reports itself as a Mac; touch points tell them apart.
const isIPad = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
export const isIOS = /iPhone|iPod/.test(ua) || isIPad;
export const isAndroid = /Android/.test(ua);

/** True in the phone build, where Orca is a remote for a desktop. */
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
