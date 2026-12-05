import { useConnectionStore } from "../stores/connectionStore";
import type { ClipboardImage } from "./platform";

const MAX_EDGE = 2048;
const MAX_PNG_DATA_URL_LEN = 2_600_000;

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Could not read image"));
    reader.readAsDataURL(file);
  });
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image"));
    img.src = url;
  });
}

/**
 * Decode and normalize a picked photo/screenshot (including iOS HEIC) into a
 * compact PNG or JPEG base64 payload ready to upload to the desktop.
 */
export async function prepareImageFile(file: File): Promise<ClipboardImage> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImage(objectUrl);
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) throw new Error("Empty image");

    const scale = Math.min(1, MAX_EDGE / Math.max(srcW, srcH));
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement("canvas");
    canvas.width = dstW;
    canvas.height = dstH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.drawImage(img, 0, 0, dstW, dstH);

    const preferPng = file.type === "image/png" || file.type === "image/webp" || file.type === "image/gif";
    if (preferPng) {
      const pngUrl = canvas.toDataURL("image/png");
      if (pngUrl.length <= MAX_PNG_DATA_URL_LEN) {
        return { base64: pngUrl, mime: "image/png" };
      }
    }

    const jpgUrl = canvas.toDataURL("image/jpeg", 0.88);
    return { base64: jpgUrl, mime: "image/jpeg" };
  } catch {
    const dataUrl = await readAsDataUrl(file);
    const mime = file.type && file.type.startsWith("image/") ? file.type : "image/png";
    return { base64: dataUrl, mime };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** Save an image into the desktop's temp folder and return its desktop file path. */
export async function uploadImageToDesktop(image: ClipboardImage): Promise<string> {
  return useConnectionStore.getState().invoke<string>("save_clipboard_image", {
    base64: image.base64,
    mime: image.mime,
  });
}

/** Format a desktop image path for pasting into a CLI assistant or shell prompt. */
export function formatPathForTerminal(path: string): string {
  const safe = !/[\s"'\\$`!;&|()<>]/.test(path);
  return safe ? `${path} ` : `"${path.replace(/(["\\$`])/g, "\\$1")}" `;
}
