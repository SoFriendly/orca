import { watchTerminalPdf } from "@/lib/terminalPdf";
import { bindIOSKeyboard, isNativeTextKey } from "../lib/iosTerminalKeyboard";
import { keyboardCorrection } from "../lib/keyboardCorrection";
import { DELETE_INPUT_LINE, isTerminalProbeReply } from "@/lib/terminalSessions";
import { useConnectionStore } from "../stores/connectionStore";
// A terminal running on the desktop, drawn here with xterm.js.
import { createPortal } from "react-dom";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Command, Delete } from "lucide-react";
import { Terminal as XTerm, type ILink, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { ImageAddon } from "@xterm/addon-image";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { openUrl } from "@tauri-apps/plugin-opener";
import "@xterm/xterm/css/xterm.css";
import { cn } from "@/lib/utils";
import { hslToHex } from "@/lib/colorUtils";
import { KittyUnicodeAddon } from "@/lib/kittyUnicodeAddon";
import { findFileLinksInLine, parseFileUri, resolveFilePath } from "@/lib/fileLinks";
import { haptics, isIOS, keyTap } from "../lib/platform";
import { useUiStore } from "../stores/uiStore";
import { useTerminalStore, type AttachInfo } from "../stores/terminalStore";
import { useThemeStore, type ResolvedTheme } from "../stores/themeStore";
import {
  FileViewerSheet,
  InlineImageSheet,
  type MobileFileTarget,
  type MobileInlineImage,
} from "./FileViewerSheet";
import { TerminalCopySheet, type TerminalSnapshot } from "./TerminalCopySheet";

const ANSI: Record<"dark" | "tokyo" | "light", ITheme> = {
  dark: {
    black: "#000000", red: "#ff5555", green: "#50fa7b", yellow: "#f1fa8c",
    blue: "#6272a4", magenta: "#ff79c6", cyan: "#8be9fd", white: "#f8f8f2",
    brightBlack: "#6272a4", brightRed: "#ff6e6e", brightGreen: "#69ff94", brightYellow: "#ffffa5",
    brightBlue: "#d6acff", brightMagenta: "#ff92df", brightCyan: "#a4ffff", brightWhite: "#ffffff",
  },
  tokyo: {
    black: "#15161e", red: "#f7768e", green: "#9ece6a", yellow: "#e0af68",
    blue: "#7aa2f7", magenta: "#bb9af7", cyan: "#7dcfff", white: "#a9b1d6",
    brightBlack: "#414868", brightRed: "#f7768e", brightGreen: "#9ece6a", brightYellow: "#e0af68",
    brightBlue: "#7aa2f7", brightMagenta: "#bb9af7", brightCyan: "#7dcfff", brightWhite: "#c0caf5",
  },
  light: {
    black: "#383a42", red: "#e45649", green: "#50a14f", yellow: "#c18401",
    blue: "#4078f2", magenta: "#a626a4", cyan: "#0184bc", white: "#fafafa",
    brightBlack: "#a0a1a7", brightRed: "#e06c75", brightGreen: "#98c379", brightYellow: "#d19a66",
    brightBlue: "#61afef", brightMagenta: "#c678dd", brightCyan: "#56b6c2", brightWhite: "#ffffff",
  },
};

// Background, text and cursor follow the app theme (whatever it is, including
// one synced from the desktop); the 16 ANSI colours come from the nearest set.
function terminalTheme(theme: ResolvedTheme, light: boolean): ITheme {
  const css = getComputedStyle(document.documentElement);
  const color = (name: string, fallback: string) => {
    const value = css.getPropertyValue(name).trim();
    try {
      return value ? hslToHex(value) : fallback;
    } catch {
      return fallback;
    }
  };
  const background = color("--background", light ? "#ffffff" : "#121212");
  const primary = color("--primary", "#7c5cdb");
  return {
    ...ANSI[light ? "light" : theme === "tokyo" ? "tokyo" : "dark"],
    background,
    foreground: color("--foreground", light ? "#383a42" : "#e0e0e0"),
    cursor: primary,
    cursorAccent: background,
    selectionBackground: `${primary}40`,
  };
}

// xterm's touch recognizer supplies page coordinates, but its mouse reporter
// reads client coordinates. Momentum events reuse the last finger position.
function supplyGestureCoordinates(host: HTMLElement) {
  let point: { clientX: number; clientY: number } | undefined;
  const update = (event: Event) => {
    const gesture = event as MouseEvent;
    if (event.type === "-xterm-gesturestart") point = undefined;
    if (Number.isFinite(gesture.pageX) && Number.isFinite(gesture.pageY)) {
      point = { clientX: gesture.pageX - window.scrollX, clientY: gesture.pageY - window.scrollY };
    }
    if (point && !Number.isFinite(gesture.clientX)) Object.assign(event, point);
  };
  const events = ["-xterm-gesturestart", "-xterm-gesturechange"];
  for (const name of events) host.addEventListener(name, update, true);
  return () => {
    for (const name of events) host.removeEventListener(name, update, true);
  };
}

export interface RemoteXtermHandle {
  focus: () => void;
  blur: () => void;
  /** Send bytes as if typed, honouring a held Ctrl from the key bar. */
  send: (data: string) => void;
  /** Paste text respecting bracketed paste mode when the terminal enables it. */
  paste: (text: string) => void;
  clear: () => void;
  /** Open the native text selection & copy sheet for this terminal's buffer. */
  openCopySheet: () => void;
}

interface Props {
  terminalId: string;
  className?: string;
  fontSize?: number;
  /** Show the row of keys a phone keyboard lacks (Esc, Tab, Ctrl, arrows). */
  keyBar?: boolean;
  children?: React.ReactNode;
}

const KEYS: { label: string; data: string; aria?: string }[] = [
  { label: "esc", data: "\x1b", aria: "Escape" },
  { label: "tab", data: "\t", aria: "Tab" },
  { label: "^C", data: "\x03", aria: "Control C" },
  { label: "/", data: "/" },
  { label: "|", data: "|" },
  { label: "~", data: "~" },
  { label: "-", data: "-" },
];

/** What Shift makes of the keys that aren't letters. */
const SHIFTED: Record<string, string> = {
  "\t": "\x1b[Z",
  "\r": "\n",
  "\x1b[A": "\x1b[1;2A",
  "\x1b[B": "\x1b[1;2B",
  "\x1b[C": "\x1b[1;2C",
  "\x1b[D": "\x1b[1;2D",
};

/** What Alt (and Alt+Shift) makes of arrow keys. */
const ALT_ARROWS: Record<string, { alt: string; altShift: string }> = {
  "\x1b[A": { alt: "\x1b[1;3A", altShift: "\x1b[1;4A" },
  "\x1b[B": { alt: "\x1b[1;3B", altShift: "\x1b[1;4B" },
  "\x1b[C": { alt: "\x1b[1;3C", altShift: "\x1b[1;4C" },
  "\x1b[D": { alt: "\x1b[1;3D", altShift: "\x1b[1;4D" },
};

type Direction = "up" | "down" | "left" | "right";
const ARROW: Record<Direction, string> = {
  up: "\x1b[A",
  down: "\x1b[B",
  left: "\x1b[D",
  right: "\x1b[C",
};
/** How far the thumb must travel from where it landed before it counts as a flick. */
const FLICK = 14;
/** Holding a direction repeats it, like a held key. */
const REPEAT_DELAY = 380;
const REPEAT_EVERY = 70;

function BackspaceKey({ erase }: { erase: () => void }) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const press = useRef<{ x: number; y: number; pointerId: number; repeated: boolean; moved: boolean } | null>(null);
  const lastMoved = useRef(false);
  const stop = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  useEffect(() => {
    window.addEventListener("blur", stop);
    document.addEventListener("visibilitychange", stop);
    return () => {
      stop();
      window.removeEventListener("blur", stop);
      document.removeEventListener("visibilitychange", stop);
    };
  }, []);
  return (
    <button
      type="button"
      aria-label="Backspace (hold to repeat)"
      className="m-capsule-key touch-pan-x"
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return;
        stop();
        lastMoved.current = false;
        const state = { x: e.clientX, y: e.clientY, pointerId: e.pointerId, repeated: false, moved: false };
        press.current = state;
        const repeat = () => {
          if (press.current !== state || state.moved) return;
          state.repeated = true;
          haptics.selection();
          erase();
          timer.current = setTimeout(repeat, REPEAT_EVERY);
        };
        timer.current = setTimeout(repeat, REPEAT_DELAY);
      }}
      onPointerMove={(e) => {
        const state = press.current;
        if (!state || state.pointerId !== e.pointerId || state.moved) return;
        if (Math.hypot(e.clientX - state.x, e.clientY - state.y) > 8) {
          state.moved = true;
          lastMoved.current = true;
          stop();
        }
      }}
      onPointerUp={(e) => {
        const state = press.current;
        press.current = null;
        stop();
        if (!state || state.pointerId !== e.pointerId || state.moved || state.repeated) return;
        haptics.selection();
        erase();
      }}
      onPointerCancel={() => {
        lastMoved.current = true;
        press.current = null;
        stop();
      }}
      onMouseDown={(e) => e.preventDefault()}
      onTouchEnd={(e) => {
        if (!lastMoved.current && e.cancelable) e.preventDefault();
      }}
      onClick={(e) => { if (e.detail === 0) erase(); }}
    >
      <Delete className="size-[18px]" strokeWidth={1.9} />
    </button>
  );
}

/** Horizontally scrollable shortcuts strip with edge fade only where overflow exists. */
function ScrollableKeyStrip({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState<"none" | "left" | "right" | "both">("none");

  const updateFade = () => {
    const el = ref.current;
    if (!el) return;
    const hasLeft = el.scrollLeft > 4;
    const hasRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    const next = hasLeft && hasRight ? "both" : hasLeft ? "left" : hasRight ? "right" : "none";
    setFade((prev) => (prev === next ? prev : next));
  };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    updateFade();
    const raf = requestAnimationFrame(updateFade);
    const ro = new ResizeObserver(updateFade);
    ro.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  return (
    <div className="m-capsule m-capsule-strip min-w-0 flex-1">
      <div
        ref={ref}
        data-fade={fade}
        onScroll={updateFade}
        className="m-capsule-scroll scrollbar-none"
      >
        {children}
      </div>
    </div>
  );
}

/** Diameter of the dial that opens under the thumb while the stick is held. */
const DIAL = 104;
/** Where each direction's quarter of the dial starts, for a conic gradient (0 is up, clockwise). */
const WEDGE_FROM: Record<Direction, number> = { up: -45, right: 45, down: 135, left: 225 };
const DIRECTIONS: Direction[] = ["up", "right", "down", "left"];

/**
 * The four arrow keys as one control. Press it and it opens into a dial under
 * the thumb; lean in a direction and that quarter lights up and the arrow is
 * sent, repeating while held. Slide to another quarter without lifting.
 */
function ArrowStick({ onArrow }: { onArrow: (data: string) => void }) {
  const origin = useRef<{ x: number; y: number } | null>(null);
  const direction = useRef<Direction | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [leaning, setLeaning] = useState<Direction | null>(null);
  /** Centre of the open dial, in the body's coordinates; null while closed. */
  const [dial, setDial] = useState<{ x: number; y: number } | null>(null);

  const stop = () => {
    clearTimeout(timer.current);
    origin.current = null;
    direction.current = null;
    setLeaning(null);
    setDial(null);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  const lean = (next: Direction | null) => {
    if (next === direction.current) return;
    clearTimeout(timer.current);
    direction.current = next;
    setLeaning(next);
    if (!next) return;
    const fire = () => {
      haptics.selection();
      onArrow(ARROW[next]);
    };
    fire();
    const repeat = () => {
      fire();
      timer.current = setTimeout(repeat, REPEAT_EVERY);
    };
    timer.current = setTimeout(repeat, REPEAT_DELAY);
  };

  return (
    <>
      <button
        aria-label="Arrow keys: press and lean up, down, left or right"
        className="relative flex size-10 shrink-0 touch-none items-center justify-center rounded-full text-foreground"
        style={{ opacity: dial ? 0 : 1 }}
        onPointerDown={(e) => {
          // Don't take focus from the terminal, or the keyboard drops.
          e.preventDefault();
          origin.current = { x: e.clientX, y: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
          // Open the dial over the button, kept whole inside the screen (the
          // keyboard is right below).
          const button = e.currentTarget.getBoundingClientRect();
          const body = document.body.getBoundingClientRect();
          const half = DIAL / 2 + 4;
          const clamp = (v: number, max: number) => Math.min(Math.max(v, half), max - half);
          setDial({
            x: clamp(button.left + button.width / 2 - body.left, body.width),
            y: clamp(button.top + button.height / 2 - body.top, body.height),
          });
          haptics.impact("light");
        }}
        onPointerMove={(e) => {
          if (!origin.current) return;
          const dx = e.clientX - origin.current.x;
          const dy = e.clientY - origin.current.y;
          if (Math.hypot(dx, dy) < FLICK) return lean(null);
          lean(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "right" : "left") : dy > 0 ? "down" : "up");
        }}
        onPointerUp={stop}
        onPointerCancel={stop}
        // See keyTap: without these the keyboard drops when the finger lifts.
        onTouchEnd={(e) => e.cancelable && e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
      >
        <svg viewBox="0 0 28 28" className="size-7" fill="none" aria-hidden>
          <circle cx="14" cy="14" r="12.25" stroke="currentColor" strokeWidth="1.5" opacity="0.9" />
          <g fill="currentColor">
            <path d="M14 3.6l2.6 3.3h-5.2z" opacity="0.75" />
            <path d="M14 24.4l-2.6-3.3h5.2z" opacity="0.75" />
            <path d="M3.6 14l3.3-2.6v5.2z" opacity="0.75" />
            <path d="M24.4 14l-3.3 2.6v-5.2z" opacity="0.75" />
            <circle cx="14" cy="14" r="4.4" />
          </g>
        </svg>
      </button>
      {dial &&
        createPortal(
          <div
            aria-hidden
            className="m-dial pointer-events-none absolute z-40"
            style={{ left: dial.x - DIAL / 2, top: dial.y - DIAL / 2, width: DIAL, height: DIAL }}
          >
            {leaning && (
              <div
                className="absolute inset-0 rounded-full"
                style={{
                  background: `conic-gradient(from ${WEDGE_FROM[leaning]}deg, hsl(var(--info)) 0deg 90deg, transparent 90deg)`,
                }}
              />
            )}
            {DIRECTIONS.map((d, i) => (
              <div key={d} className="absolute inset-0" style={{ transform: `rotate(${i * 90}deg)` }}>
                <div
                  className="m-dial-arrow"
                  style={{ opacity: leaning === d ? 1 : 0.28, borderBottomColor: leaning === d ? "#0b0b0f" : "currentColor" }}
                />
              </div>
            ))}
            <div className="m-dial-knob" />
          </div>,
          document.body
        )}
    </>
  );
}

function bitmapToDataUrl(source: ImageBitmap | HTMLCanvasElement): string | null {
  try {
    if (source instanceof HTMLCanvasElement) return source.toDataURL("image/png");
    const canvas = document.createElement("canvas");
    canvas.width = source.width;
    canvas.height = source.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

function getTerminalCwd(terminalId: string): string {
  const state = useConnectionStore.getState();
  return (
    state.remoteTerminals.find((t) => t.id === terminalId)?.cwd ||
    state.activeProject?.path ||
    ""
  );
}

function getLogicalLine(term: XTerm, bufferRow: number): {
  lines: string[];
  startRow: number;
  full: string;
} | null {
  const buf = term.buffer.active;
  if (bufferRow < 0 || bufferRow >= buf.length) return null;
  let startRow = bufferRow;
  while (startRow > 0) {
    const l = buf.getLine(startRow);
    if (!l || !l.isWrapped) break;
    startRow--;
  }
  const lines: string[] = [];
  let row = startRow;
  while (row < buf.length) {
    const l = buf.getLine(row);
    if (!l) break;
    lines.push(l.translateToString(true));
    row++;
    const next = buf.getLine(row);
    if (!next || !next.isWrapped) break;
  }
  return { lines, startRow, full: lines.join("") };
}

function getOsc8UriAtCell(term: XTerm, col: number, bufferRow: number): string | null {
  try {
    const core = (term as unknown as {
      _core?: {
        _bufferService?: {
          buffer?: {
            lines?: {
              get?: (row: number) => {
                getTrimmedLength: () => number;
                hasContent: (c: number) => boolean;
                loadCell: (c: number, cell: unknown) => {
                  hasExtendedAttrs: () => boolean;
                  extended?: { urlId?: number };
                };
              } | undefined;
            };
          };
        };
        _oscLinkService?: {
          getLinkData?: (urlId: number) => { uri?: string } | undefined;
        };
      };
    })._core;
    const line = core?._bufferService?.buffer?.lines?.get?.(bufferRow);
    if (!line || col < 0 || col >= line.getTrimmedLength()) return null;
    const workCell = term.buffer.active.getNullCell();
    const cell = line.loadCell(col, workCell);
    const urlId = cell.hasExtendedAttrs() ? cell.extended?.urlId : 0;
    if (!urlId) return null;
    return core?._oscLinkService?.getLinkData?.(urlId)?.uri ?? null;
  } catch {
    return null;
  }
}

const PLAIN_URL_REGEX = /https?:\/\/[^\s<>"'`)\]}]+/g;

function findPlainUrlAtOffset(text: string, offset: number): string | null {
  PLAIN_URL_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PLAIN_URL_REGEX.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (offset >= start && offset < end) {
      return m[0].replace(/[.,;:!?]+$/, "");
    }
  }
  return null;
}

function snapshotTerminal(term: XTerm, targetBufferRow?: number): TerminalSnapshot {
  const buf = term.buffer.active;
  const maxRawRows = 800;
  const startRaw = Math.max(0, buf.length - maxRawRows);

  const lines: string[] = [];
  let focusLine: number | undefined;
  let current = "";
  let hasCurrent = false;

  for (let row = startRaw; row < buf.length; row++) {
    const line = buf.getLine(row);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && hasCurrent) {
      current += text;
    } else {
      if (hasCurrent) lines.push(current);
      current = text;
      hasCurrent = true;
    }
    if (targetBufferRow !== undefined && row === targetBufferRow) {
      focusLine = lines.length;
    }
  }
  if (hasCurrent) lines.push(current);

  // Trim trailing empty rows at the bottom of the buffer.
  while (lines.length > 0 && !lines[lines.length - 1].trim()) {
    lines.pop();
  }
  if (focusLine !== undefined && focusLine >= lines.length) {
    focusLine = lines.length > 0 ? lines.length - 1 : undefined;
  }

  // Visible viewport text for 1-tap Copy Screen.
  const visible: string[] = [];
  const viewStart = buf.viewportY;
  const viewEnd = Math.min(buf.length, viewStart + term.rows);
  for (let row = viewStart; row < viewEnd; row++) {
    const line = buf.getLine(row);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && visible.length > 0) visible[visible.length - 1] += text;
    else visible.push(text);
  }
  while (visible.length > 0 && !visible[visible.length - 1].trim()) visible.pop();

  return {
    lines,
    visibleText: visible.join("\n"),
    focusLine,
    cols: term.cols,
  };
}

const RemoteXterm = forwardRef<RemoteXtermHandle, Props>(function RemoteXterm(
  { terminalId, className, fontSize = 13, keyBar = true, children },
  ref
) {
  const [pdfPath, setPdfPath] = useState<string | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const imageAddonRef = useRef<ImageAddon | null>(null);
  const kittyAddonRef = useRef<KittyUnicodeAddon | null>(null);
  const keyboardOpen = useUiStore((s) => s.keyboardOpen);
  const ctrl = useUiStore((s) => s.ctrl);
  const alt = useUiStore((s) => s.alt);
  const shift = useUiStore((s) => s.shift);
  const toggleModifier = useUiStore((s) => s.toggleModifier);
  const tapRef = useRef<{ x: number; y: number; at: number } | null>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const longPressedRef = useRef(false);
  const [viewingFile, setViewingFile] = useState<MobileFileTarget | null>(null);
  const [viewingImage, setViewingImage] = useState<MobileInlineImage | null>(null);
  const [copySnapshot, setCopySnapshot] = useState<TerminalSnapshot | null>(null);
  const theme = useThemeStore((s) => s.resolved);
  const light = useThemeStore((s) => s.light);
  const customTheme = useThemeStore((s) => s.customTheme);

  const resetKeyboard = useRef<(() => void) | undefined>(undefined);
  const transmit = (data: string) => {
    resetKeyboard.current?.();
    const { shift, ctrl, alt } = useUiStore.getState();
    let out = data;
    if (shift && !alt) {
      out = SHIFTED[data] ?? (data.length === 1 ? data.toUpperCase() : data);
    }
    if (ctrl && out.length === 1) {
      const code = out.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) out = String.fromCharCode(code - 64);
    }
    if (alt) {
      const arrow = ALT_ARROWS[data];
      if (arrow) {
        out = shift ? arrow.altShift : arrow.alt;
      } else if (shift && out.length === 1) {
        out = `\x1b${out.toUpperCase()}`;
      } else {
        out = `\x1b${out}`;
      }
    }
    useTerminalStore.getState().sendInput(terminalId, out);
  };
  const transmitRef = useRef(transmit);
  transmitRef.current = transmit;

  useImperativeHandle(ref, () => ({
    focus: () => termRef.current?.focus(),
    blur: () => termRef.current?.blur(),
    send: (data) => transmitRef.current(data),
    paste: (text) => {
      const term = termRef.current;
      if (term) {
        resetKeyboard.current?.();
        term.paste(text);
      } else {
        transmitRef.current(text);
      }
    },
    clear: () => termRef.current?.clear(),
    openCopySheet: () => {
      const term = termRef.current;
      if (!term) return;
      haptics.selection();
      setCopySnapshot(snapshotTerminal(term));
    },
  }));

  const [ready, setReady] = useState<{ terminalId: string; fontSize: number }>();
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let fontsReady = false;
    const check = () => {
      if (!cancelled && fontsReady && host.clientWidth && host.clientHeight) {
        observer.disconnect();
        setReady({ terminalId, fontSize });
      }
    };
    const observer = new ResizeObserver(check);
    observer.observe(host);
    Promise.allSettled(["", "bold ", "italic ", "bold italic "].map(
      (style) => document.fonts.load(`${style}${fontSize}px "MesloLGS NF"`),
    )).then(() => { fontsReady = true; check(); });
    return () => { cancelled = true; observer.disconnect(); };
  }, [terminalId, fontSize]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || ready?.terminalId !== terminalId || ready.fontSize !== fontSize) return;
    const { resolved: t, light: l } = useThemeStore.getState();
    const openUri = (uri: string) => {
      const file = parseFileUri(uri);
      if (file) {
        haptics.selection();
        setViewingFile(file);
        return;
      }
      openUrl(uri).catch(() => {});
    };

    const term = new XTerm({
      theme: terminalTheme(t, l),
      fontFamily: '"MesloLGS NF", "SF Mono", Menlo, monospace',
      fontSize,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      linkHandler: {
        activate: (_event, uri) => openUri(uri),
      },
    });
    const fit = new FitAddon();
    const imageAddon = new ImageAddon();
    const kittyAddon = new KittyUnicodeAddon();
    term.loadAddon(fit);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    term.loadAddon(new WebLinksAddon((_event, uri) => openUri(uri)));
    term.loadAddon(imageAddon);
    term.loadAddon(kittyAddon);
    term.open(host);
    const removeGestureListener = supplyGestureCoordinates(host);
    setPdfPath(null);
    const pdfWatcher = watchTerminalPdf(term, setPdfPath);
    // Answer XTVERSION so phone-spawned assistants also detect iTerm2 inline images.
    term.parser.registerCsiHandler({ prefix: ">", final: "q" }, () => {
      term.input("\x1bP>|iTerm2 3.6.0\x1b\\", false);
      return true;
    });
    // Pointer/trackpad file link provider on non-iOS; touch taps are handled in onPointerUp
    // so xterm's Linkifier2 never interferes with iOS touch scrolling or keyboard focus.
    const fileLinkDisposable = !isIOS
      ? term.registerLinkProvider({
          provideLinks(bufferLineNumber, callback) {
            const logical = getLogicalLine(term, bufferLineNumber - 1);
            if (!logical || !logical.full.trim()) {
              callback(undefined);
              return;
            }
            const parsed = findFileLinksInLine(logical.full);
            if (parsed.length === 0) {
              callback(undefined);
              return;
            }
            const cum: number[] = [0];
            for (const l of logical.lines) cum.push(cum[cum.length - 1] + l.length);
            const cwd = getTerminalCwd(terminalId);
            const result: ILink[] = parsed.map((link) => {
              let sLine = 0;
              for (let i = logical.lines.length - 1; i >= 0; i--) {
                if (link.startIndex >= cum[i]) { sLine = i; break; }
              }
              let eLine = 0;
              for (let i = logical.lines.length - 1; i >= 0; i--) {
                if (link.endIndex > cum[i]) { eLine = i; break; }
              }
              return {
                range: {
                  start: { x: link.startIndex - cum[sLine] + 1, y: logical.startRow + sLine + 1 },
                  end: { x: link.endIndex - cum[eLine] + 1, y: logical.startRow + eLine + 1 },
                },
                text: link.text,
                activate: () => {
                  haptics.selection();
                  setViewingFile({
                    path: resolveFilePath(link.path, cwd),
                    line: link.line,
                    endLine: link.endLine,
                    column: link.column,
                  });
                },
              };
            });
            callback(result);
          },
        })
      : null;
    termRef.current = term;
    imageAddonRef.current = imageAddon;
    kittyAddonRef.current = kittyAddon;

    // Keep command casing while letting the phone keyboard correct words.
    const input = term.textarea;
    if (input) {
      input.setAttribute("autocapitalize", "none");
      input.setAttribute("autocorrect", "on");
      input.setAttribute("autocomplete", "off");
      input.setAttribute("spellcheck", "true");
    }

    const iosKeyboard = isIOS && input ? bindIOSKeyboard(input, (data) => {
      if (term.options.scrollOnUserInput) term.scrollToBottom();
      useTerminalStore.getState().sendInput(terminalId, data);
    }) : undefined;
    resetKeyboard.current = iosKeyboard?.reset;
    term.attachCustomKeyEventHandler((event) => {
      const { ctrl, alt, shift } = useUiStore.getState();
      if (iosKeyboard && !ctrl && !alt && !shift && isNativeTextKey(event)) {
        // Leave the default text edit to iOS. At an empty field xterm handles
        // Backspace directly, including deletion of existing remote text.
        if (event.key !== "Backspace" || input?.value) return false;
      }
      if (event.key !== "Backspace" || !event.metaKey || event.isComposing) return true;
      event.preventDefault();
      if (event.type === "keydown") transmitRef.current(DELETE_INPUT_LINE);
      return false;
    });
    let beforeCorrection: string | undefined;
    let imeEcho: string | undefined;
    let echoTimer: ReturnType<typeof setTimeout>;
    const ignoreImeEcho = (data: string) => {
      imeEcho = data;
      clearTimeout(echoTimer);
      echoTimer = setTimeout(() => { imeEcho = undefined; }, 0);
    };
    // Some software keyboards repeat deletions through beforeinput without a keydown.
    const beforeInput = (event: InputEvent) => {
      beforeCorrection = undefined;
      if (!input || event.isComposing) return;
      if (event.inputType === "insertReplacementText") {
        beforeCorrection = input.value;
      } else if (event.inputType === "deleteContentBackward") {
        // Let the keyboard update its own word context as well.
        ignoreImeEcho("\x7f");
        transmitRef.current("\x7f");
      }
    };
    const afterInput = (event: InputEvent) => {
      if (!input || beforeCorrection === undefined || event.inputType !== "insertReplacementText") return;
      const before = beforeCorrection;
      beforeCorrection = undefined;
      const after = input.value;
      const suffix = after.slice(input.selectionEnd);
      if (!before.endsWith(suffix)) return;
      const data = keyboardCorrection(before.slice(0, before.length - suffix.length), after.slice(0, input.selectionEnd));
      if (data) useTerminalStore.getState().sendInput(terminalId, data);

      // A keyCode 229 also schedules xterm's textarea-diff fallback on Android.
      // The replacement above already includes its insertion or deletion.
      if (after.length > before.length) ignoreImeEcho(after.replace(before, ""));
      else if (after.length < before.length) ignoreImeEcho("\x7f");
      else ignoreImeEcho(after);
    };
    if (!iosKeyboard) {
      input?.addEventListener("beforeinput", beforeInput);
      input?.addEventListener("input", afterInput);
    }
    const store = useTerminalStore.getState();
    let disposed = false;
    let isReplaying = true;
    let awaitingReplay = false;
    let pendingReplay: Uint8Array[] = [];
    let replayEpoch = 0;

    const onData = term.onData((data) => {
      if (data === imeEcho) {
        imeEcho = undefined;
        return;
      }
      imeEcho = undefined;
      // Replaying a query must never inject its historical reply into the live PTY.
      if (isTerminalProbeReply(data)) {
        if (!isReplaying) {
          store.sendInput(terminalId, data, true);
        }
        return;
      }
      transmitRef.current(data);
    });

    // Default mouse encoding uses byte coordinates outside the UTF-8 text path.
    const onBinary = term.onBinary((data) => store.sendInput(terminalId, btoa(data), false, "base64"));

    // Resize the local xterm and desktop PTY once any width-matched replay finishes.
    let lastSize = "";
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const refit = () => {
      clearTimeout(resizeTimer);
      if (disposed || isReplaying || awaitingReplay) return;
      if (!host.clientWidth || !host.clientHeight) {
        lastSize = "";
        return;
      }
      const size = fit.proposeDimensions();
      if (!size || size.cols < 2 || size.rows < 1) return;
      const dimensions = `${size.cols}x${size.rows}`;
      if (lastSize === dimensions) return;
      const resize = () => {
        term.resize(size.cols, size.rows);
        lastSize = dimensions;
        store.resizeTerminal(terminalId, size.cols, size.rows).catch(() => {
          if (lastSize === dimensions) lastSize = "";
        });
      };
      if (lastSize) resizeTimer = setTimeout(resize, 120);
      else resize();
    };

    const flushReplay = ({ cols, rows, alternateScreen, mouseModes }: AttachInfo) => {
      if (!awaitingReplay || disposed) return;
      awaitingReplay = false;
      const epoch = replayEpoch;

      const chunks = pendingReplay;
      pendingReplay = [];

      // Cursor addressing during replay depends on both dimensions.
      term.resize(cols, rows);
      // A long replay may start after the agent entered the alternate screen.
      if (alternateScreen) term.write("\x1b[?1049h");
      for (const chunk of chunks) {
        term.write(chunk);
      }
      term.write(mouseModes ?? "", () => {
        if (epoch !== replayEpoch || disposed) return;
        isReplaying = false;
        lastSize = "";
        refit();
        term.scrollToBottom();
      });
    };

    const startAttach = (resetTerm: boolean) => {
      replayEpoch++;
      clearTimeout(resizeTimer);
      // A phone-spawned PTY is already streaming before its view mounts.
      // The portal only sends history when adding a new watcher.
      pendingReplay = resetTerm ? [] : store.getOutput(terminalId);
      isReplaying = true;
      awaitingReplay = true;
      if (resetTerm) {
        term.reset();
        store.clearOutput(terminalId);
      }
      useConnectionStore.getState().attachTerminal(terminalId, true);
    };

    const unsubscribe = store.subscribe(terminalId, (chunk) => {
      if (awaitingReplay) pendingReplay.push(chunk);
      else term.write(chunk);
    });
    const unsubAttach = store.onAttached(terminalId, (info) => flushReplay(info));
    startAttach(false);

    let detached = false;
    let detachTimer: ReturnType<typeof setTimeout> | undefined;
    const detach = () => {
      clearTimeout(detachTimer);
      detachTimer = undefined;
      if (detached) return;
      detached = true;
      useConnectionStore.getState().detachTerminal(terminalId);
      store.clearOutput(terminalId);
    };
    const reattach = () => {
      clearTimeout(detachTimer);
      detachTimer = undefined;
      if (useConnectionStore.getState().status !== "connected") return;
      if (detached) {
        detached = false;
        startAttach(true);
      } else {
        lastSize = "";
        refit();
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        // Delay detach briefly so Control Center / Notification Center glances
        // do not reset and replay the terminal, while locking the phone releases
        // the shared PTY back to the desktop.
        clearTimeout(detachTimer);
        detachTimer = setTimeout(detach, 4000);
      } else if (document.visibilityState === "visible") {
        reattach();
      }
    };
    const unsubConn = useConnectionStore.subscribe((state, prev) => {
      if (state.status !== "connected") {
        detached = true;
      } else if (prev.status !== "connected" && document.visibilityState === "visible") {
        reattach();
      }
    });
    const observer = new ResizeObserver(refit);
    observer.observe(host);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      disposed = true;
      clearTimeout(resizeTimer);
      clearTimeout(echoTimer);
      clearTimeout(detachTimer);
      clearTimeout(longPressTimerRef.current);
      unsubConn();
      unsubAttach();
      detach();
      iosKeyboard?.dispose();
      resetKeyboard.current = undefined;
      input?.removeEventListener("beforeinput", beforeInput);
      input?.removeEventListener("input", afterInput);
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      removeGestureListener();
      onBinary.dispose();
      onData.dispose();
      fileLinkDisposable?.dispose();
      unsubscribe();
      pdfWatcher.dispose();
      term.dispose();
      termRef.current = null;
      imageAddonRef.current = null;
      kittyAddonRef.current = null;
    };
  }, [terminalId, fontSize, ready]);

  useEffect(() => {
    // The theme class lands on <html> in the same tick; read colours after it.
    const id = requestAnimationFrame(() => {
      if (termRef.current) {
        termRef.current.options.theme = terminalTheme(theme, light);
      }
    });
    return () => cancelAnimationFrame(id);
  }, [theme, light, customTheme]);

  const erase = (wholeLine = false) => {
    // The shell's separate command field can hold focus while the bar is used.
    const field = document.activeElement;
    if (field instanceof HTMLInputElement) {
      if (wholeLine) field.select();
      document.execCommand("delete");
    } else {
      transmitRef.current(wholeLine ? DELETE_INPUT_LINE : "\x7f");
    }
  };

  const press = (data: string) => {
    haptics.selection();
    transmit(data);
  };

  return (
    <div className={cn("relative flex min-h-0 flex-col bg-background", className)}>
      {pdfPath && (
        <button type="button" className="absolute right-2 top-2 z-10 rounded-lg border bg-card px-3 py-2 text-sm shadow"
          onClick={() => setViewingFile({ path: pdfPath })}>Open PDF</button>
      )}
      <div
        ref={hostRef}
        className="min-h-0 flex-1 overflow-hidden"
        onPointerDown={(e) => {
          if (e.pointerType === "touch") e.preventDefault();
          tapRef.current = { x: e.clientX, y: e.clientY, at: e.timeStamp };
          longPressedRef.current = false;
          clearTimeout(longPressTimerRef.current);
          const clientY = e.clientY;
          longPressTimerRef.current = setTimeout(() => {
            longPressTimerRef.current = undefined;
            const term = termRef.current;
            if (!term) return;
            longPressedRef.current = true;
            tapRef.current = null;
            let bufferRow: number | undefined;
            const screen = term.element?.querySelector(".xterm-screen") as HTMLElement | null;
            if (screen && term.rows > 0) {
              const rect = screen.getBoundingClientRect();
              const relY = clientY - rect.top;
              if (relY >= 0 && relY <= rect.height) {
                const viewRow = Math.min(term.rows - 1, Math.floor((relY / rect.height) * term.rows));
                bufferRow = term.buffer.active.viewportY + viewRow;
              }
            }
            haptics.impact("medium");
            setCopySnapshot(snapshotTerminal(term, bufferRow));
          }, 480);
        }}
        onPointerMove={(e) => {
          const down = tapRef.current;
          if (!down) return;
          if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 10) {
            clearTimeout(longPressTimerRef.current);
            longPressTimerRef.current = undefined;
          }
        }}
        onPointerCancel={() => {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = undefined;
          tapRef.current = null;
        }}
        onPointerUp={(e) => {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = undefined;
          if (longPressedRef.current) {
            longPressedRef.current = false;
            return;
          }
          // xterm takes over touch events for scrolling, so no click ever fires
          // on a phone. A short, still touch is a tap: check inline images &
          // links at the tapped cell first, otherwise bring up the keyboard.
          const down = tapRef.current;
          tapRef.current = null;
          if (!down || e.timeStamp - down.at > 400) return;
          if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 10) return;

          const term = termRef.current;
          if (!term) return;

          // 1. Tap on a Kitty Unicode Placeholder image -> zoomable lightbox.
          const kittyHit = kittyAddonRef.current?.getImageAtClientPoint(e.clientX, e.clientY);
          if (kittyHit) {
            const dataUrl = bitmapToDataUrl(kittyHit.bitmap);
            if (dataUrl) {
              haptics.selection();
              setViewingImage({ dataUrl, width: kittyHit.width, height: kittyHit.height });
              return;
            }
          }

          // Compute exact tapped buffer cell (0-based col, bufferRow).
          const screen = term.element?.querySelector(".xterm-screen") as HTMLElement | null;
          if (screen && term.cols > 0 && term.rows > 0) {
            const rect = screen.getBoundingClientRect();
            const relX = e.clientX - rect.left;
            const relY = e.clientY - rect.top;
            if (relX >= 0 && relY >= 0 && relX <= rect.width && relY <= rect.height) {
              const col = Math.min(term.cols - 1, Math.floor((relX / rect.width) * term.cols));
              const viewRow = Math.min(term.rows - 1, Math.floor((relY / rect.height) * term.rows));
              const bufferRow = term.buffer.active.viewportY + viewRow;

              // 2. Tap on a direct Kitty / iTerm2 / Sixel image rendered by ImageAddon.
              try {
                const directImg = imageAddonRef.current?.getImageAtBufferCell(col, bufferRow);
                if (directImg) {
                  const dataUrl = bitmapToDataUrl(directImg);
                  if (dataUrl) {
                    haptics.selection();
                    setViewingImage({ dataUrl, width: directImg.width, height: directImg.height });
                    return;
                  }
                }
              } catch {}

              // 3. Tap on an OSC 8 hyperlink (`file://...` or web URL).
              const oscUri = getOsc8UriAtCell(term, col, bufferRow);
              if (oscUri) {
                const parsed = parseFileUri(oscUri);
                haptics.selection();
                if (parsed) {
                  setViewingFile(parsed);
                } else {
                  openUrl(oscUri).catch(() => {});
                }
                return;
              }

              // 4. Tap on a file path or plain URL in the logical line.
              const logical = getLogicalLine(term, bufferRow);
              if (logical && logical.full.trim()) {
                let offset = col;
                for (let i = 0; i < bufferRow - logical.startRow; i++) {
                  offset += logical.lines[i]?.length ?? 0;
                }
                const plainUrl = findPlainUrlAtOffset(logical.full, offset);
                if (plainUrl) {
                  haptics.selection();
                  openUrl(plainUrl).catch(() => {});
                  return;
                }
                const fileLinks = findFileLinksInLine(logical.full);
                const hit = fileLinks.find(
                  (l) =>
                    offset >= l.startIndex &&
                    offset < l.endIndex,
                );
                // A TUI may show just a filename for a link into another directory.
                // Let it resolve that label using its own mouse handler.
                if (hit && (term.modes.mouseTrackingMode === "none" || hit.path.includes("/") || hit.line !== undefined)) {
                  haptics.selection();
                  const cwd = getTerminalCwd(terminalId);
                  setViewingFile({
                    path: resolveFilePath(hit.path, cwd),
                    line: hit.line,
                    endLine: hit.endLine,
                    column: hit.column,
                  });
                  return;
                }
              }
            }
          }

          // xterm handles mouse reporting and its negotiated encoding. WebKit
          // suppresses the matching mouse events for touches in its scroll area.
          if (e.pointerType === "touch" && term.modes.mouseTrackingMode !== "none" && screen) {
            for (const type of ["mousedown", "mouseup"]) {
              screen.dispatchEvent(new MouseEvent(type, {
                bubbles: true, cancelable: true, button: 0, buttons: type === "mousedown" ? 1 : 0,
                clientX: e.clientX, clientY: e.clientY,
              }));
            }
          }
          term.focus();
        }}
      />
      <FileViewerSheet file={viewingFile} onClose={() => setViewingFile(null)} />
      <InlineImageSheet image={viewingImage} onClose={() => setViewingImage(null)} />
      <TerminalCopySheet snapshot={copySnapshot} onClose={() => setCopySnapshot(null)} />
      {keyBar && (
        // Three glass capsules: the sticky modifiers, the keys a phone keyboard
        // buries (this one scrolls sideways and fades out at its ends), and
        // the arrow stick with hide-keyboard.
        <div className="m-capsule-bar flex shrink-0 items-center gap-2 px-2 py-1.5">
          <div className="m-capsule shrink-0">
            <button
              {...keyTap(() => {
                haptics.selection();
                toggleModifier("ctrl");
              })}
              aria-pressed={ctrl}
              className={cn("m-capsule-key m-capsule-mod", ctrl && "m-capsule-key-on")}
            >
              ctrl
            </button>
            <button
              {...keyTap(() => {
                haptics.selection();
                toggleModifier("alt");
              })}
              aria-pressed={alt}
              className={cn("m-capsule-key m-capsule-mod", alt && "m-capsule-key-on")}
            >
              alt
            </button>
            <button
              {...keyTap(() => {
                haptics.selection();
                toggleModifier("shift");
              })}
              aria-pressed={shift}
              className={cn("m-capsule-key m-capsule-mod", shift && "m-capsule-key-on")}
            >
              shift
            </button>
          </div>
          <ScrollableKeyStrip>
            {children}
            <BackspaceKey erase={() => erase()} />
            <button
              {...keyTap(() => erase(true))}
              aria-label="Delete input line (Command Backspace)"
              className="m-capsule-key gap-0.5"
            >
              <Command className="size-[15px]" strokeWidth={2} />
              <Delete className="size-[18px]" strokeWidth={1.9} />
            </button>
            {KEYS.map((key) => (
              <button
                key={key.label}
                {...keyTap(() => press(key.data))}
                aria-label={key.aria ?? key.label}
                className="m-capsule-key"
              >
                {key.label}
              </button>
            ))}
          </ScrollableKeyStrip>
          <div className="m-capsule m-capsule-right shrink-0">
            <ArrowStick onArrow={transmit} />
            <button
              {...keyTap(() => {
                if (keyboardOpen) (document.activeElement as HTMLElement | null)?.blur();
                else termRef.current?.focus();
              })}
              aria-label={keyboardOpen ? "Hide keyboard" : "Show keyboard"}
              aria-pressed={keyboardOpen}
              className="m-capsule-key"
            >
              {/* Drawn to the arrow stick's size, so the two read as a pair. */}
              <svg viewBox="0 0 28 28" className="size-7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="3" y="4.5" width="22" height="13.5" rx="3" />
                <path d="M7.5 9h.01M11.8 9h.01M16.1 9h.01M20.4 9h.01M7.5 13.3h.01M20.4 13.3h.01M11.5 13.3h5" />
                <path d={keyboardOpen ? "M10.5 22l3.5 2.6 3.5-2.6" : "M10.5 24.6L14 22l3.5 2.6"} />
              </svg>
            </button>
          </div>
        </div>
      )}
    </div>
  );
});

export default RemoteXterm;
