import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

/**
 * On macOS 26 and later, back this window with real Liquid Glass instead of the
 * blur it is created with. The blur has to go first: both sit behind the page,
 * and the blur is on top.
 *
 * Does nothing on older macOS (the blur stays) and on other platforms.
 */
export async function useLiquidGlassWindow() {
  if (!navigator.platform.toUpperCase().includes("MAC")) return;
  try {
    const { supported } = await invoke<{ supported: boolean }>("plugin:system-components|is_glass_supported");
    if (!supported) return;
    await getCurrentWindow().clearEffects();
    await invoke("plugin:system-components|set_window_glass", { options: {} });
  } catch (err) {
    console.warn("[glass] keeping the blurred window background:", err);
  }
}
