import { keyboardCorrection } from "../lib/keyboardCorrection";
import { DELETE_INPUT_LINE } from "@/lib/terminalSessions";
import { useConnectionStore } from "../stores/connectionStore";
// A terminal running on the desktop, drawn here with xterm.js.
import { createPortal } from "react-dom";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Terminal as XTerm, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { openUrl } from "@tauri-apps/plugin-opener";
import "@xterm/xterm/css/xterm.css";
import { cn } from "@/lib/utils";
import { hslToHex } from "@/lib/colorUtils";
import { haptics, keyTap } from "../lib/platform";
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
  const stop = () => clearTimeout(timer.current);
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
      className="m-capsule-key touch-none"
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        stop();
        erase();
        const repeat = () => {
          erase();
          timer.current = setTimeout(repeat, REPEAT_EVERY);
        };
        timer.current = setTimeout(repeat, REPEAT_DELAY);
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onMouseDown={(e) => e.preventDefault()}
      onTouchEnd={(e) => e.cancelable && e.preventDefault()}
      onClick={(e) => { if (e.detail === 0) erase(); }}
    >
      ⌫
    </button>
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
  const ctrl = useUiStore((s) => s.ctrl);
  const shift = useUiStore((s) => s.shift);
  const toggleModifier = useUiStore((s) => s.toggleModifier);
  const tapRef = useRef<{ x: number; y: number; at: number } | null>(null);
  const theme = useThemeStore((s) => s.resolved);
  const light = useThemeStore((s) => s.light);
  const customTheme = useThemeStore((s) => s.customTheme);

  const transmit = (data: string) => {
    const { shift, ctrl } = useUiStore.getState();
    let out = data;
    if (shift) {
      out = SHIFTED[data] ?? (data.length === 1 ? data.toUpperCase() : data);
    }
    if (ctrl && out.length === 1) {
      const code = out.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) out = String.fromCharCode(code - 64);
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

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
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

    term.attachCustomKeyEventHandler((event) => {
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
    input?.addEventListener("beforeinput", beforeInput);
    input?.addEventListener("input", afterInput);
    useConnectionStore.getState().attachTerminal(terminalId);
    const store = useTerminalStore.getState();
    for (const chunk of store.getOutput(terminalId)) term.write(chunk);
    const unsubscribe = store.subscribe(terminalId, (chunk) => term.write(chunk));
    const onData = term.onData((data) => {
      if (data !== imeEcho) transmitRef.current(data);
      imeEcho = undefined;
    });

    // Tell the desktop PTY our size whenever it really changes.
    let lastSize = "";
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const refit = () => {
      if (!host.clientWidth || !host.clientHeight) return;
      try {
        fit.fit();
      } catch {
        return;
      }
      const size = `${term.cols}x${term.rows}`;
      if (size === lastSize || term.cols < 20 || term.rows < 4) return;
      lastSize = size;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        useTerminalStore.getState().resizeTerminal(terminalId, term.cols, term.rows).catch(() => {});
      }, 120);
    };
    const observer = new ResizeObserver(refit);
    observer.observe(host);
    // The bundled font changes the cell size once it loads.
    document.fonts?.ready.then(refit).catch(() => {});
    refit();

    return () => {
      clearTimeout(resizeTimer);
      clearTimeout(echoTimer);
      input?.removeEventListener("beforeinput", beforeInput);
      input?.removeEventListener("input", afterInput);
      observer.disconnect();
      onData.dispose();
      unsubscribe();
      term.dispose();
      termRef.current = null;
    };
  }, [terminalId, fontSize]);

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
        <div className="flex shrink-0 items-center gap-2 px-2 py-1.5">
          <div className="m-capsule shrink-0">
            <button
              {...keyTap(() => {
                haptics.selection();
                toggleModifier("ctrl");
              })}
              aria-pressed={ctrl}
              className={cn("m-capsule-key", ctrl && "m-capsule-key-on")}
            >
              ctrl
            </button>
            <button
              {...keyTap(() => {
                haptics.selection();
                toggleModifier("shift");
              })}
              aria-pressed={shift}
              className={cn("m-capsule-key", shift && "m-capsule-key-on")}
            >
              shift
            </button>
          </div>
          <div className="m-capsule min-w-0 flex-1 overflow-hidden">
            <div className="m-capsule-scroll scrollbar-none">
            <BackspaceKey erase={() => erase()} />
            <button
              {...keyTap(() => erase(true))}
              aria-label="Delete input line (Command Backspace)"
              className="m-capsule-key"
            >
              ⌘⌫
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
            </div>
          </div>
          <div className="m-capsule shrink-0">
            <ArrowStick onArrow={transmit} />
            <button
              onClick={() => {
                // Whatever holds the keyboard: this terminal, or a field beside it.
                termRef.current?.blur();
                (document.activeElement as HTMLElement | null)?.blur?.();
              }}
              aria-label="Hide keyboard"
              className="m-capsule-key"
            >
              {/* Drawn to the arrow stick's size, so the two read as a pair. */}
              <svg viewBox="0 0 28 28" className="size-7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="3" y="4.5" width="22" height="13.5" rx="3" />
                <path d="M7.5 9h.01M11.8 9h.01M16.1 9h.01M20.4 9h.01M7.5 13.3h.01M20.4 13.3h.01M11.5 13.3h5" />
                <path d="M10.5 22l3.5 2.6 3.5-2.6" />
              </svg>
            </button>
          </div>
        </div>
      )}
    </div>
  );
});

export default RemoteXterm;
