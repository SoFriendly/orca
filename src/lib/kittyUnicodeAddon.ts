import type { IDisposable, ITerminalAddon, Terminal, IBufferCell } from "@xterm/xterm";

/**
 * Kitty Graphics Unicode Placeholder addon for xterm.js.
 *
 * `@xterm/addon-image` implements direct Kitty placements (`a=T` / `a=p`), iTerm2
 * OSC 1337, and Sixel, but does NOT implement Kitty Unicode Placeholders (`U=1` +
 * `U+10EEEE` + row/column combining diacritics), which Claude Code (when Kitty is
 * enabled) and Antigravity CLI use to embed images inside TUI grids.
 *
 * Register this addon AFTER `ImageAddon`. xterm's APC parser dispatches handlers
 * in LIFO order:
 * - Virtual placements (`U=1`) are handled here and return `true` so `ImageAddon`
 *   does not draw a duplicate cursor-anchored image.
 * - Image transmissions (`a=t`) are decoded/cached here and return `false` so
 *   `ImageAddon` also keeps a copy for any non-virtual `a=p` placements.
 * - Deletes (`a=d`) purge our cache and return `false` so `ImageAddon` cleans up too.
 */

const PLACEHOLDER_CP = 0x10eeee;
const PLACEHOLDER_STR = String.fromCodePoint(PLACEHOLDER_CP);
const MAX_STORED_IMAGES = 128;

// Official 297-entry Kitty row/column diacritic table (gen/rowcolumn-diacritics.txt).
const DIACRITIC_CODEPOINTS: readonly number[] = [
  0x0305, 0x030d, 0x030e, 0x0310, 0x0312, 0x033d, 0x033e, 0x033f, 0x0346, 0x034a,
  0x034b, 0x034c, 0x0350, 0x0351, 0x0352, 0x0357, 0x035b, 0x0363, 0x0364, 0x0365,
  0x0366, 0x0367, 0x0368, 0x0369, 0x036a, 0x036b, 0x036c, 0x036d, 0x036e, 0x036f,
  0x0483, 0x0484, 0x0485, 0x0486, 0x0487, 0x0592, 0x0593, 0x0594, 0x0595, 0x0597,
  0x0598, 0x0599, 0x059c, 0x059d, 0x059e, 0x059f, 0x05a0, 0x05a1, 0x05a8, 0x05a9,
  0x05ab, 0x05ac, 0x05af, 0x05c4, 0x0610, 0x0611, 0x0612, 0x0613, 0x0614, 0x0615,
  0x0616, 0x0617, 0x0657, 0x0658, 0x0659, 0x065a, 0x065b, 0x065d, 0x065e, 0x06d6,
  0x06d7, 0x06d8, 0x06d9, 0x06da, 0x06db, 0x06dc, 0x06df, 0x06e0, 0x06e1, 0x06e2,
  0x06e4, 0x06e7, 0x06e8, 0x06eb, 0x06ec, 0x0730, 0x0732, 0x0733, 0x0735, 0x0736,
  0x073a, 0x073d, 0x073f, 0x0740, 0x0741, 0x0743, 0x0745, 0x0747, 0x0749, 0x074a,
  0x07eb, 0x07ec, 0x07ed, 0x07ee, 0x07ef, 0x07f0, 0x07f1, 0x07f3, 0x0816, 0x0817,
  0x0818, 0x0819, 0x081b, 0x081c, 0x081d, 0x081e, 0x081f, 0x0820, 0x0821, 0x0822,
  0x0823, 0x0825, 0x0826, 0x0827, 0x0829, 0x082a, 0x082b, 0x082c, 0x082d, 0x0951,
  0x0953, 0x0954, 0x0f82, 0x0f83, 0x0f86, 0x0f87, 0x135d, 0x135e, 0x135f, 0x17dd,
  0x193a, 0x1a17, 0x1a75, 0x1a76, 0x1a77, 0x1a78, 0x1a79, 0x1a7a, 0x1a7b, 0x1a7c,
  0x1b6b, 0x1b6d, 0x1b6e, 0x1b6f, 0x1b70, 0x1b71, 0x1b72, 0x1b73, 0x1cd0, 0x1cd1,
  0x1cd2, 0x1cda, 0x1cdb, 0x1ce0, 0x1dc0, 0x1dc1, 0x1dc3, 0x1dc4, 0x1dc5, 0x1dc6,
  0x1dc7, 0x1dc8, 0x1dc9, 0x1dcb, 0x1dcc, 0x1dd1, 0x1dd2, 0x1dd3, 0x1dd4, 0x1dd5,
  0x1dd6, 0x1dd7, 0x1dd8, 0x1dd9, 0x1dda, 0x1ddb, 0x1ddc, 0x1ddd, 0x1dde, 0x1ddf,
  0x1de0, 0x1de1, 0x1de2, 0x1de3, 0x1de4, 0x1de5, 0x1de6, 0x1dfe, 0x20d0, 0x20d1,
  0x20d4, 0x20d5, 0x20d6, 0x20d7, 0x20db, 0x20dc, 0x20e1, 0x20e7, 0x20e9, 0x20f0,
  0x2cef, 0x2cf0, 0x2cf1, 0x2de0, 0x2de1, 0x2de2, 0x2de3, 0x2de4, 0x2de5, 0x2de6,
  0x2de7, 0x2de8, 0x2de9, 0x2dea, 0x2deb, 0x2dec, 0x2ded, 0x2dee, 0x2def, 0x2df0,
  0x2df1, 0x2df2, 0x2df3, 0x2df4, 0x2df5, 0x2df6, 0x2df7, 0x2df8, 0x2df9, 0x2dfa,
  0x2dfb, 0x2dfc, 0x2dfd, 0x2dfe, 0x2dff, 0xa66f, 0xa67c, 0xa67d, 0xa6f0, 0xa6f1,
  0xa8e0, 0xa8e1, 0xa8e2, 0xa8e3, 0xa8e4, 0xa8e5, 0xa8e6, 0xa8e7, 0xa8e8, 0xa8e9,
  0xa8ea, 0xa8eb, 0xa8ec, 0xa8ed, 0xa8ee, 0xa8ef, 0xa8f0, 0xa8f1, 0xaab0, 0xaab2,
  0xaab3, 0xaab7, 0xaab8, 0xaabe, 0xaabf, 0xaac1, 0xfe20, 0xfe21, 0xfe22, 0xfe23,
  0xfe24, 0xfe25, 0xfe26, 0x10a0f, 0x10a38, 0x1d185, 0x1d186, 0x1d187, 0x1d188,
  0x1d189, 0x1d1aa, 0x1d1ab, 0x1d1ac, 0x1d1ad, 0x1d242, 0x1d243, 0x1d244,
];

const DIACRITIC_TO_INDEX = new Map<number, number>(
  DIACRITIC_CODEPOINTS.map((cp, idx) => [cp, idx]),
);

export function diacriticToIndex(codePoint: number): number | undefined {
  return DIACRITIC_TO_INDEX.get(codePoint);
}

export interface ParsedPlaceholderCell {
  row?: number;
  col?: number;
  idMsb?: number;
}

/** Parse diacritics following U+10EEEE in a cell's string. Returns null if not a placeholder. */
export function parsePlaceholderChars(chars: string): ParsedPlaceholderCell | null {
  if (!chars.startsWith(PLACEHOLDER_STR)) return null;
  const indices: number[] = [];
  let i = PLACEHOLDER_STR.length;
  while (i < chars.length) {
    const cp = chars.codePointAt(i);
    if (cp === undefined) break;
    i += cp > 0xffff ? 2 : 1;
    const idx = DIACRITIC_TO_INDEX.get(cp);
    if (idx !== undefined) indices.push(idx);
  }
  return {
    row: indices[0],
    col: indices[1],
    idMsb: indices[2],
  };
}

interface KittyParams {
  action?: string;
  transmission?: string;
  compression?: string;
  deleteSelector?: string;
  format?: number;
  id?: number;
  imageNumber?: number;
  placementId?: number;
  width?: number;
  height?: number;
  columns?: number;
  rows?: number;
  more?: number;
  quiet?: number;
  unicodePlaceholder?: number;
  x?: number;
  y?: number;
  sourceWidth?: number;
  sourceHeight?: number;
}

export function parseKittyParams(ctrl: string): KittyParams {
  const params: KittyParams = {};
  if (!ctrl) return params;
  for (const part of ctrl.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    switch (k) {
      case "a": params.action = v; break;
      case "t": params.transmission = v; break;
      case "o": params.compression = v; break;
      case "d": params.deleteSelector = v; break;
      case "f": params.format = parseInt(v, 10); break;
      case "i": params.id = parseInt(v, 10); break;
      case "I": params.imageNumber = parseInt(v, 10); break;
      case "p": params.placementId = parseInt(v, 10); break;
      case "s": params.width = parseInt(v, 10); break;
      case "v": params.height = parseInt(v, 10); break;
      case "c": params.columns = parseInt(v, 10); break;
      case "r": params.rows = parseInt(v, 10); break;
      case "m": params.more = parseInt(v, 10); break;
      case "q": params.quiet = parseInt(v, 10); break;
      case "U": params.unicodePlaceholder = parseInt(v, 10); break;
      case "x": params.x = parseInt(v, 10); break;
      case "y": params.y = parseInt(v, 10); break;
      case "w": params.sourceWidth = parseInt(v, 10); break;
      case "h": params.sourceHeight = parseInt(v, 10); break;
    }
  }
  return params;
}

interface StoredImage {
  id: number;
  bitmap: ImageBitmap | null;
  width: number;
  height: number;
  decoding: Promise<void>;
}

interface VirtualPlacement {
  imageId: number;
  placementId: number;
  cols: number;
  rows: number;
  srcX: number;
  srcY: number;
  srcW: number;
  srcH: number;
}

interface PendingChunk {
  params: KittyParams;
  b64Chunks: string[];
  totalChars: number;
}

export interface RenderedImageHit {
  imageId: number;
  bitmap: ImageBitmap;
  width: number;
  height: number;
}

interface DrawnRect {
  x: number;
  y: number;
  w: number;
  h: number;
  imageId: number;
}

const MAX_ENCODED_CHARS = 32 * 1024 * 1024;

function decodeBase64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function decompressZlib(bytes: Uint8Array): Promise<Uint8Array> {
  const run = async (format: CompressionFormat) => {
    const ds = new DecompressionStream(format);
    const writer = ds.writable.getWriter();
    writer.write(new Uint8Array(bytes));
    writer.close();
    const parts: Uint8Array[] = [];
    const reader = ds.readable.getReader();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      total += value.length;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  };
  try {
    return await run("deflate");
  } catch {
    return await run("deflate-raw");
  }
}

async function decodeImageBitmap(
  rawBytes: Uint8Array,
  format: number,
  width: number,
  height: number,
  compression?: string,
): Promise<ImageBitmap> {
  let bytes = rawBytes;
  if (compression === "z") {
    bytes = await decompressZlib(bytes);
  }
  if (format === 100) {
    const blob = new Blob([new Uint8Array(bytes)], { type: "image/png" });
    return createImageBitmap(blob);
  }
  if (!width || !height) {
    throw new Error("Missing width/height for raw pixel Kitty image");
  }
  const pixelCount = width * height;
  if (format === 32) {
    if (bytes.length < pixelCount * 4) throw new Error("Insufficient RGBA bytes");
    const rgba = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, pixelCount * 4);
    return createImageBitmap(new ImageData(new Uint8ClampedArray(rgba), width, height));
  }
  if (format === 24) {
    if (bytes.length < pixelCount * 3) throw new Error("Insufficient RGB bytes");
    const rgba = new Uint8ClampedArray(pixelCount * 4);
    for (let i = 0, s = 0, d = 0; i < pixelCount; i++, s += 3, d += 4) {
      rgba[d] = bytes[s];
      rgba[d + 1] = bytes[s + 1];
      rgba[d + 2] = bytes[s + 2];
      rgba[d + 3] = 255;
    }
    return createImageBitmap(new ImageData(rgba, width, height));
  }
  throw new Error(`Unsupported Kitty pixel format: ${format}`);
}

function solidCssColor(color: string | undefined): string {
  if (!color) return "#18181b";
  // Strip 8-digit hex alpha suffix (e.g. #1e1e2e00 used for macOS vibrancy) so the
  // fill cleanly masks U+10EEEE replacement glyphs underneath the image.
  if (/^#[0-9a-fA-F]{8}$/.test(color)) return color.slice(0, 7);
  return color;
}

export class KittyUnicodeAddon implements ITerminalAddon {
  private terminal?: Terminal;
  private disposables: IDisposable[] = [];
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private images = new Map<number, StoredImage>();
  private placements = new Map<string, VirtualPlacement>();
  private pending = new Map<number, PendingChunk>();
  private lastPendingId = 0;
  private nextAutoId = 0x700000;
  private rafId: number | null = null;
  private drawnRects: DrawnRect[] = [];
  private disposed = false;

  // Per-APC parse state
  private apcInCtrl = true;
  private apcCtrl = "";
  private apcPayloadParts: string[] = [];
  private apcPayloadLen = 0;
  private apcAborted = false;

  activate(terminal: Terminal): void {
    this.terminal = terminal;
    this.disposed = false;

    const core = (terminal as unknown as {
      _core?: {
        _inputHandler?: {
          _parser?: {
            registerApcHandler: (
              ident: { final: string },
              handler: {
                start: () => void;
                put: (data: Uint32Array, start: number, end: number) => void;
                end: (success: boolean) => boolean | Promise<boolean>;
              },
            ) => IDisposable;
          };
        };
      };
    })._core;

    const parser = core?._inputHandler?._parser;
    if (parser) {
      this.disposables.push(
        parser.registerApcHandler(
          { final: "G" },
          {
            start: () => this.onApcStart(),
            put: (data, start, end) => this.onApcPut(data, start, end),
            end: (success) => this.onApcEnd(success),
          },
        ),
      );
    }

    this.disposables.push(
      terminal.onRender(() => this.scheduleDraw()),
      terminal.onScroll(() => this.scheduleDraw()),
      terminal.onResize(() => this.scheduleDraw()),
      terminal.onWriteParsed(() => this.scheduleDraw()),
      terminal.buffer.onBufferChange(() => this.scheduleDraw()),
    );
  }

  dispose(): void {
    this.disposed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    for (const img of this.images.values()) img.bitmap?.close();
    this.images.clear();
    this.placements.clear();
    this.pending.clear();
    this.drawnRects = [];
    if (this.canvas) {
      this.canvas.remove();
      this.canvas = null;
      this.ctx = null;
    }
    this.terminal = undefined;
  }

  /** Hit-test rendered virtual placeholder images using viewport client coordinates. */
  getImageAtClientPoint(clientX: number, clientY: number): RenderedImageHit | null {
    if (!this.canvas || this.drawnRects.length === 0) return null;
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    for (let i = this.drawnRects.length - 1; i >= 0; i--) {
      const r = this.drawnRects[i];
      if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
        const stored = this.images.get(r.imageId);
        if (stored?.bitmap) {
          return {
            imageId: stored.id,
            bitmap: stored.bitmap,
            width: stored.width,
            height: stored.height,
          };
        }
      }
    }
    return null;
  }

  private onApcStart(): void {
    this.apcInCtrl = true;
    this.apcCtrl = "";
    this.apcPayloadParts = [];
    this.apcPayloadLen = 0;
    this.apcAborted = false;
  }

  private onApcPut(data: Uint32Array, start: number, end: number): void {
    if (this.apcAborted) return;
    let pos = start;
    if (this.apcInCtrl) {
      let semi = -1;
      for (let i = start; i < end; i++) {
        if (data[i] === 59 /* ';' */) {
          semi = i;
          break;
        }
      }
      const ctrlEnd = semi === -1 ? end : semi;
      let chunk = "";
      for (let i = pos; i < ctrlEnd; i++) chunk += String.fromCodePoint(data[i]);
      this.apcCtrl += chunk;
      if (this.apcCtrl.length > 2048) {
        this.apcAborted = true;
        return;
      }
      if (semi === -1) return;
      this.apcInCtrl = false;
      pos = semi + 1;
    }
    if (pos < end) {
      const len = end - pos;
      if (this.apcPayloadLen + len > MAX_ENCODED_CHARS) {
        this.apcAborted = true;
        return;
      }
      // Decode ASCII payload slice in bounded chunks to avoid call-stack limits.
      let str = "";
      for (let i = pos; i < end; i++) str += String.fromCharCode(data[i]);
      this.apcPayloadParts.push(str);
      this.apcPayloadLen += len;
    }
  }

  private onApcEnd(success: boolean): boolean {
    if (!success || this.apcAborted) return false;

    const params = parseKittyParams(this.apcCtrl);
    const payload = this.apcPayloadParts.join("");
    const action = params.action ?? "t";

    // Handle deletes (clean our virtual state, then fall through to ImageAddon).
    if (action === "d") {
      this.handleDelete(params);
      return false;
    }

    // Never intercept query probes — let ImageAddon answer `a=q`.
    if (action === "q") {
      return false;
    }

    // Virtual placement without payload (`a=p,U=1,...`).
    if (action === "p" && params.unicodePlaceholder === 1) {
      this.registerPlacement(params);
      this.sendOk(params);
      this.scheduleDraw();
      return true;
    }

    // Only intercept transmit / transmit+display when medium is direct (or continuation chunk).
    const idKey = params.id ?? params.imageNumber ?? this.lastPendingId ?? 0;
    const existing = this.pending.get(idKey);
    const effectiveAction = existing ? (existing.params.action ?? "t") : action;
    const effectiveVirtual =
      (existing?.params.unicodePlaceholder ?? params.unicodePlaceholder) === 1;
    const effectiveMedium = existing?.params.transmission ?? params.transmission ?? "d";

    if (effectiveMedium !== "d") {
      return false;
    }

    if (effectiveAction !== "t" && effectiveAction !== "T") {
      return false;
    }

    // Accumulate chunked transmissions (`m=1`).
    if (params.more === 1) {
      if (existing) {
        if (payload) {
          existing.b64Chunks.push(payload);
          existing.totalChars += payload.length;
        }
      } else {
        this.pending.set(idKey, {
          params: { ...params },
          b64Chunks: payload ? [payload] : [],
          totalChars: payload.length,
        });
      }
      this.lastPendingId = idKey;
      // If this is a virtual placement (`U=1`), consume it so ImageAddon does not
      // buffer chunks or draw a cursor placement when the final chunk arrives.
      return effectiveVirtual;
    }

    // Final chunk (or single-chunk transmission).
    let mergedParams = params;
    let fullB64 = payload;
    if (existing) {
      this.pending.delete(idKey);
      if (this.lastPendingId === idKey) this.lastPendingId = 0;
      mergedParams = { ...existing.params, ...params };
      if (payload) existing.b64Chunks.push(payload);
      fullB64 = existing.b64Chunks.join("");
    }

    if (fullB64.length > 0) {
      const assignedId = mergedParams.id ?? mergedParams.imageNumber ?? this.nextAutoId++;
      this.storeEncodedImage(assignedId, mergedParams, fullB64);
      if (effectiveVirtual) {
        this.registerPlacement({ ...mergedParams, id: assignedId });
        this.sendOk({ ...mergedParams, id: assignedId });
        this.scheduleDraw();
        // Consume `U=1` so ImageAddon doesn't also draw at the cursor.
        return true;
      }
    }

    // Non-virtual `a=t` / `a=T`: we cached the image for any later `a=p,U=1`,
    // and fall through to ImageAddon for direct display / OK replies.
    return false;
  }

  private storeEncodedImage(id: number, params: KittyParams, b64: string): void {
    const prev = this.images.get(id);
    if (prev?.bitmap) prev.bitmap.close();
    if (!this.images.has(id) && this.images.size >= MAX_STORED_IMAGES) {
      const oldest = this.images.keys().next().value;
      if (oldest !== undefined) {
        this.images.get(oldest)?.bitmap?.close();
        this.images.delete(oldest);
      }
    }

    const entry: StoredImage = {
      id,
      bitmap: null,
      width: params.width ?? 0,
      height: params.height ?? 0,
      decoding: Promise.resolve(),
    };

    entry.decoding = (async () => {
      try {
        const bytes = decodeBase64ToBytes(b64);
        const bitmap = await decodeImageBitmap(
          bytes,
          params.format ?? 32,
          params.width ?? 0,
          params.height ?? 0,
          params.compression,
        );
        if (this.disposed || this.images.get(id) !== entry) {
          bitmap.close();
          return;
        }
        entry.bitmap = bitmap;
        entry.width = bitmap.width;
        entry.height = bitmap.height;
        this.scheduleDraw();
      } catch (err) {
        console.warn("[KittyUnicode] Failed to decode image", id, err);
      }
    })();

    this.images.set(id, entry);
  }

  private registerPlacement(params: KittyParams): void {
    const imageId = params.id ?? params.imageNumber;
    if (imageId === undefined) return;
    const placementId = params.placementId ?? 0;
    const key = `${imageId}:${placementId}`;
    this.placements.set(key, {
      imageId,
      placementId,
      cols: params.columns ?? 0,
      rows: params.rows ?? 0,
      srcX: params.x ?? 0,
      srcY: params.y ?? 0,
      srcW: params.sourceWidth ?? 0,
      srcH: params.sourceHeight ?? 0,
    });
  }

  private handleDelete(params: KittyParams): void {
    const sel = params.deleteSelector ?? "a";
    if (sel === "a" || sel === "A") {
      for (const img of this.images.values()) img.bitmap?.close();
      this.images.clear();
      this.placements.clear();
      this.pending.clear();
      this.scheduleDraw();
      return;
    }
    if ((sel === "i" || sel === "I") && params.id !== undefined) {
      const id = params.id;
      if (params.placementId !== undefined) {
        this.placements.delete(`${id}:${params.placementId}`);
      } else {
        for (const key of this.placements.keys()) {
          if (key.startsWith(`${id}:`)) this.placements.delete(key);
        }
        if (sel === "I") {
          this.images.get(id)?.bitmap?.close();
          this.images.delete(id);
        }
      }
      this.scheduleDraw();
    }
  }

  private sendOk(params: KittyParams): void {
    const quiet = params.quiet ?? 0;
    if (quiet >= 1) return;
    const id = params.id;
    if (id === undefined) return;
    const p = params.placementId ? `,p=${params.placementId}` : "";
    const reply = `\x1b_Gi=${id}${p};OK\x1b\\`;
    const core = (this.terminal as unknown as {
      _core?: { coreService?: { triggerDataEvent?: (data: string) => void } };
    })?._core;
    core?.coreService?.triggerDataEvent?.(reply);
  }

  private ensureCanvas(): {
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
    cellW: number;
    cellH: number;
  } | null {
    const term = this.terminal;
    if (!term?.element) return null;
    const screen = term.element.querySelector(".xterm-screen") as HTMLElement | null;
    if (!screen) return null;

    if (!this.canvas || this.canvas.parentElement !== screen) {
      this.canvas?.remove();
      const canvas = document.createElement("canvas");
      canvas.className = "orca-kitty-unicode-layer";
      canvas.style.position = "absolute";
      canvas.style.left = "0";
      canvas.style.top = "0";
      canvas.style.width = "100%";
      canvas.style.height = "100%";
      canvas.style.pointerEvents = "none";
      canvas.style.zIndex = "6";
      screen.appendChild(canvas);
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
    }
    if (!this.ctx) return null;

    const dims = (term as unknown as {
      _core?: { _renderService?: { dimensions?: { css?: { cell?: { width: number; height: number }; canvas?: { width: number; height: number } } } } };
    })._core?._renderService?.dimensions?.css;

    const cssW = dims?.canvas?.width || screen.clientWidth;
    const cssH = dims?.canvas?.height || screen.clientHeight;
    const cellW = dims?.cell?.width || cssW / Math.max(1, term.cols);
    const cellH = dims?.cell?.height || cssH / Math.max(1, term.rows);
    if (!cssW || !cssH || !cellW || !cellH) return null;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { canvas: this.canvas, ctx: this.ctx, cellW, cellH };
  }

  private scheduleDraw(): void {
    if (this.disposed || this.rafId !== null) return;
    if (this.images.size === 0 && this.drawnRects.length === 0) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.draw();
    });
  }

  private draw(): void {
    const term = this.terminal;
    if (!term || this.disposed) return;

    const layer = this.ensureCanvas();
    if (!layer) return;
    const { canvas, ctx, cellW, cellH } = layer;
    const dpr = window.devicePixelRatio || 1;
    ctx.clearRect(0, 0, canvas.width / dpr, canvas.height / dpr);
    this.drawnRects = [];

    if (this.images.size === 0) return;

    const buf = term.buffer.active;
    const viewportY = buf.viewportY;
    const rows = term.rows;
    const cols = term.cols;
    const reusableCell: IBufferCell = buf.getNullCell();

    // Collect horizontal runs per screen row, then merge vertically into contiguous boxes.
    interface Run {
      screenRow: number;
      screenCol: number;
      spanCols: number;
      imageId: number;
      placementId: number;
      imgRow: number;
      imgCol: number;
    }

    const runs: Run[] = [];
    for (let r = 0; r < rows; r++) {
      const line = buf.getLine(viewportY + r);
      if (!line) continue;
      let current: Run | null = null;
      let prevImgRow = 0;
      let prevImgCol = -1;
      let prevId = -1;
      let prevPid = 0;

      for (let c = 0; c < cols; c++) {
        const cell = line.getCell(c, reusableCell);
        if (!cell) {
          current = null;
          continue;
        }
        const chars = cell.getChars();
        if (!chars || !chars.startsWith(PLACEHOLDER_STR)) {
          current = null;
          prevId = -1;
          continue;
        }

        const parsed = parsePlaceholderChars(chars);
        if (!parsed) {
          current = null;
          prevId = -1;
          continue;
        }

        let imageId = 0;
        if (cell.isFgRGB()) {
          imageId = cell.getFgColor() & 0xffffff;
        } else if (cell.isFgPalette()) {
          imageId = cell.getFgColor() & 0xff;
        }
        if (parsed.idMsb !== undefined) {
          imageId = (imageId | (parsed.idMsb << 24)) >>> 0;
        }

        // Underline color encodes optional placement ID when present.
        const ext = cell as unknown as {
          isUnderlineColorRGB?: () => boolean;
          isUnderlineColorPalette?: () => boolean;
          getUnderlineColor?: () => number;
        };
        let placementId = 0;
        if (ext.isUnderlineColorRGB?.()) {
          placementId = (ext.getUnderlineColor?.() ?? 0) & 0xffffff;
        } else if (ext.isUnderlineColorPalette?.()) {
          placementId = (ext.getUnderlineColor?.() ?? 0) & 0xff;
        }

        let imgRow: number;
        let imgCol: number;
        if (parsed.row !== undefined && parsed.col !== undefined) {
          imgRow = parsed.row;
          imgCol = parsed.col;
        } else if (parsed.row !== undefined) {
          imgRow = parsed.row;
          imgCol = prevId === imageId && prevPid === placementId && prevImgRow === imgRow
            ? prevImgCol + 1
            : 0;
        } else if (prevId === imageId && prevPid === placementId) {
          imgRow = prevImgRow;
          imgCol = prevImgCol + 1;
        } else {
          imgRow = 0;
          imgCol = 0;
        }

        prevId = imageId;
        prevPid = placementId;
        prevImgRow = imgRow;
        prevImgCol = imgCol;

        if (
          current &&
          current.imageId === imageId &&
          current.placementId === placementId &&
          current.imgRow === imgRow &&
          current.imgCol + current.spanCols === imgCol &&
          current.screenCol + current.spanCols === c
        ) {
          current.spanCols++;
        } else {
          current = {
            screenRow: r,
            screenCol: c,
            spanCols: 1,
            imageId,
            placementId,
            imgRow,
            imgCol,
          };
          runs.push(current);
        }
      }
    }

    if (runs.length === 0) return;

    // Merge vertically adjacent runs with identical placement, column span, and consecutive imgRow.
    interface Box extends Run {
      spanRows: number;
    }
    const boxes: Box[] = [];
    for (const run of runs) {
      const match = boxes.find(
        (b) =>
          b.imageId === run.imageId &&
          b.placementId === run.placementId &&
          b.screenCol === run.screenCol &&
          b.spanCols === run.spanCols &&
          b.imgCol === run.imgCol &&
          b.screenRow + b.spanRows === run.screenRow &&
          b.imgRow + b.spanRows === run.imgRow,
      );
      if (match) {
        match.spanRows++;
      } else {
        boxes.push({ ...run, spanRows: 1 });
      }
    }

    const bgColor = solidCssColor(term.options.theme?.background);

    for (const box of boxes) {
      const stored = this.images.get(box.imageId);
      if (!stored?.bitmap) continue;

      const placement =
        this.placements.get(`${box.imageId}:${box.placementId}`) ??
        this.placements.get(`${box.imageId}:0`);

      const img = stored.bitmap;
      const srcBaseX = placement?.srcX || 0;
      const srcBaseY = placement?.srcY || 0;
      const srcFullW = placement?.srcW || img.width - srcBaseX;
      const srcFullH = placement?.srcH || img.height - srcBaseY;
      if (srcFullW <= 0 || srcFullH <= 0) continue;

      // Determine total grid size (in cells) of this virtual placement.
      let totalCols = placement?.cols || 0;
      let totalRows = placement?.rows || 0;
      if (totalCols <= 0 && totalRows > 0) {
        totalCols = Math.max(1, Math.ceil((srcFullW / srcFullH) * ((totalRows * cellH) / cellW)));
      } else if (totalRows <= 0 && totalCols > 0) {
        totalRows = Math.max(1, Math.ceil((srcFullH / srcFullW) * ((totalCols * cellW) / cellH)));
      } else if (totalCols <= 0 && totalRows <= 0) {
        totalCols = Math.max(box.imgCol + box.spanCols, Math.ceil(srcFullW / cellW));
        totalRows = Math.max(box.imgRow + box.spanRows, Math.ceil(srcFullH / cellH));
      }

      const fullBoxW = totalCols * cellW;
      const fullBoxH = totalRows * cellH;
      // Preserve aspect ratio inside the full virtual placement rectangle (Kitty spec).
      const scale = Math.min(fullBoxW / srcFullW, fullBoxH / srcFullH);
      const drawFullW = srcFullW * scale;
      const drawFullH = srcFullH * scale;
      // Center within the placement box (matches Kitty's default alignment).
      const offsetX = (fullBoxW - drawFullW) / 2;
      const offsetY = (fullBoxH - drawFullH) / 2;

      const clipX = box.screenCol * cellW;
      const clipY = box.screenRow * cellH;
      const clipW = box.spanCols * cellW;
      const clipH = box.spanRows * cellH;

      // Origin of the full virtual placement in viewport canvas coordinates.
      const originX = (box.screenCol - box.imgCol) * cellW + offsetX;
      const originY = (box.screenRow - box.imgRow) * cellH + offsetY;

      ctx.save();
      ctx.beginPath();
      ctx.rect(clipX, clipY, clipW, clipH);
      ctx.clip();
      // Cover the underlying U+10EEEE replacement glyphs cleanly.
      ctx.fillStyle = bgColor;
      ctx.fillRect(clipX, clipY, clipW, clipH);
      ctx.drawImage(
        img,
        srcBaseX,
        srcBaseY,
        srcFullW,
        srcFullH,
        originX,
        originY,
        drawFullW,
        drawFullH,
      );
      ctx.restore();

      this.drawnRects.push({
        x: clipX,
        y: clipY,
        w: clipW,
        h: clipH,
        imageId: box.imageId,
      });
    }
  }
}
