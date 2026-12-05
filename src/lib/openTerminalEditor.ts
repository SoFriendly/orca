import { WebviewWindow } from "@tauri-apps/api/webviewWindow";

export function openTerminalEditor(editor: string, file: string, cwd: string): Promise<void> {
  const title = `${editor} - ${file.split(/[\\/]/).pop() || file}`;
  const params = new URLSearchParams({ editor, file, cwd, title });
  return new Promise((resolve, reject) => {
    const window = new WebviewWindow(`editor-${crypto.randomUUID()}`, {
      url: `/terminal?${params}`, title, width: 900, height: 600,
      center: true, titleBarStyle: "overlay", hiddenTitle: true, visible: true,
    });
    window.once("tauri://created", () => resolve());
    window.once("tauri://error", ({ payload }) => reject(new Error(String(payload))));
  });
}
