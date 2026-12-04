import { bindIOSKeyboard, isNativeTextKey } from "../lib/iosTerminalKeyboard";
import { keyboardCorrection } from "../lib/keyboardCorrection";
import { DELETE_INPUT_LINE } from "@/lib/terminalSessions";
import { useConnectionStore } from "../stores/connectionStore";
// A terminal running on the desktop, drawn here with xterm.js.
import { createPortal } from "react-dom";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Command, Delete } from "lucide-react";
import { Terminal as XTerm, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { openUrl } from "@tauri-apps/plugin-opener";
import "@xterm/xterm/css/xterm.css";
import { cn } from "@/lib/utils";
import { hslToHex } from "@/lib/colorUtils";
import { haptics, isIOS, keyTap } from "../lib/platform";
import { useUiStore } from "../stores/uiStore";
import { useTerminalStore } from "../stores/terminalStore";
import { useThemeStore, type ResolvedTheme } from "../stores/themeStore";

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

export interface RemoteXtermHandle {
  focus: () => void;
  blur: () => void;
  /** Send bytes as if typed, honouring a held Ctrl from the key bar. */
  send: (data: string) => void;
  clear: () => void;
}

interface Props {
  terminalId: string;
  className?: string;
  fontSize?: number;
  /** Show the row of keys a phone keyboard lacks (Esc, Tab, Ctrl, arrows). */
  keyBar?: boolean;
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

const RemoteXterm = forwardRef<RemoteXtermHandle, Props>(function RemoteXterm(
  { terminalId, className, fontSize = 13, keyBar = true },
  ref
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const keyboardOpen = useUiStore((s) => s.keyboardOpen);
  const ctrl = useUiStore((s) => s.ctrl);
  const alt = useUiStore((s) => s.alt);
  const shift = useUiStore((s) => s.shift);
  const toggleModifier = useUiStore((s) => s.toggleModifier);
  const tapRef = useRef<{ x: number; y: number; at: number } | null>(null);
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
    clear: () => termRef.current?.clear(),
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
    const term = new XTerm({
      theme: terminalTheme(t, l),
      fontFamily: '"MesloLGS NF", "SF Mono", Menlo, monospace',
      fontSize,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: true,
      macOptionIsMeta: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    term.loadAddon(new WebLinksAddon((_event, uri) => openUrl(uri).catch(() => {})));
    term.open(host);
    termRef.current = term;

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
    useConnectionStore.getState().attachTerminal(terminalId);
    const store = useTerminalStore.getState();
    const onData = term.onData((data) => {
      if (data !== imeEcho) transmitRef.current(data);
      imeEcho = undefined;
    });

    // Fit before replaying cursor-addressed output. A newly visible tab also
    // reclaims its geometry if the desktop resized the shared PTY meanwhile.
    let lastSize = "";
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const refit = () => {
      clearTimeout(resizeTimer);
      if (!host.clientWidth || !host.clientHeight) {
        lastSize = "";
        return;
      }
      const size = fit.proposeDimensions();
      if (!size || size.cols < 2 || size.rows < 1) return;
      term.resize(size.cols, size.rows);
      const dimensions = `${size.cols}x${size.rows}`;
      if (lastSize === dimensions) return;
      const resize = () => {
        lastSize = dimensions;
        store.resizeTerminal(terminalId, size.cols, size.rows).catch(() => {
          if (lastSize === dimensions) lastSize = "";
        });
      };
      if (lastSize) resizeTimer = setTimeout(resize, 120);
      else resize();
    };
    refit();
    for (const chunk of store.getOutput(terminalId)) term.write(chunk);
    const unsubscribe = store.subscribe(terminalId, (chunk) => term.write(chunk));
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      useConnectionStore.getState().detachTerminal(terminalId);
      store.clearOutput(terminalId);
    };
    const reattach = () => {
      if (useConnectionStore.getState().status !== "connected") return;
      lastSize = "";
      refit();
      if (detached) {
        detached = false;
        term.reset();
        useConnectionStore.getState().attachTerminal(terminalId, true);
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        // Release the shared PTY back to the desktop while the phone is locked or in another app.
        detach();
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
      clearTimeout(resizeTimer);
      clearTimeout(echoTimer);
      unsubConn();
      detach();
      iosKeyboard?.dispose();
      resetKeyboard.current = undefined;
      input?.removeEventListener("beforeinput", beforeInput);
      input?.removeEventListener("input", afterInput);
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      onData.dispose();
      unsubscribe();
      term.dispose();
      termRef.current = null;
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
    <div className={cn("flex min-h-0 flex-col bg-background", className)}>
      <div
        ref={hostRef}
        className="min-h-0 flex-1 overflow-hidden"
        onPointerDown={(e) => {
          tapRef.current = { x: e.clientX, y: e.clientY, at: e.timeStamp };
          const term = termRef.current;
          if (term && term.cols >= 2 && term.rows >= 1) {
            useTerminalStore.getState().resizeTerminal(terminalId, term.cols, term.rows).catch(() => {});
          }
        }}
        onPointerUp={(e) => {
          // xterm takes over touch events for scrolling, so no click ever fires
          // on a phone. A short, still touch is a tap: bring up the keyboard.
          const down = tapRef.current;
          tapRef.current = null;
          if (!down || e.timeStamp - down.at > 400) return;
          if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 10) return;
          termRef.current?.focus();
        }}
      />
      {keyBar && (
        // Three glass capsules: the sticky modifiers, the keys a phone keyboard
        // buries (this one scrolls sideways and fades out at its ends), and
        // the arrow stick with hide-keyboard.
        <div className="m-capsule-bar flex shrink-0 items-center gap-2 px-2 py-1.5">
          <div className="m-capsule m-capsule-right shrink-0">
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
