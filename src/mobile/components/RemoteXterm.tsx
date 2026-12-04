// A terminal running on the desktop, drawn here with xterm.js.
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Terminal as XTerm, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, KeyboardOff } from "lucide-react";
import "@xterm/xterm/css/xterm.css";
import { cn } from "@/lib/utils";
import { hslToHex } from "@/lib/colorUtils";
import { haptics } from "../lib/platform";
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
  { label: "esc", data: "\x1b" },
  { label: "tab", data: "\t" },
  { label: "^C", data: "\x03", aria: "Control C" },
  { label: "/", data: "/" },
  { label: "|", data: "|" },
  { label: "~", data: "~" },
  { label: "-", data: "-" },
];
const ARROWS = [
  { icon: ChevronUp, data: "\x1b[A", aria: "Up" },
  { icon: ChevronDown, data: "\x1b[B", aria: "Down" },
  { icon: ChevronLeft, data: "\x1b[D", aria: "Left" },
  { icon: ChevronRight, data: "\x1b[C", aria: "Right" },
];

const RemoteXterm = forwardRef<RemoteXtermHandle, Props>(function RemoteXterm(
  { terminalId, className, fontSize = 13, keyBar = true },
  ref
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const ctrlRef = useRef(false);
  const tapRef = useRef<{ x: number; y: number; at: number } | null>(null);
  const [ctrl, setCtrl] = useState(false);
  const theme = useThemeStore((s) => s.resolved);
  const light = useThemeStore((s) => s.light);
  const customTheme = useThemeStore((s) => s.customTheme);

  const setCtrlHeld = (held: boolean) => {
    ctrlRef.current = held;
    setCtrl(held);
  };

  // With Ctrl held, a letter becomes its control code (a -> ^A ... z -> ^Z).
  const transmit = (data: string) => {
    let out = data;
    if (ctrlRef.current && data.length === 1) {
      const code = data.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) out = String.fromCharCode(code - 64);
      setCtrlHeld(false);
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

    // Phone keyboards "help" in ways a shell doesn't want.
    const input = term.textarea;
    if (input) {
      input.setAttribute("autocapitalize", "none");
      input.setAttribute("autocorrect", "off");
      input.setAttribute("autocomplete", "off");
      input.setAttribute("spellcheck", "false");
    }

    const store = useTerminalStore.getState();
    for (const chunk of store.getOutput(terminalId)) term.write(chunk);
    const unsubscribe = store.subscribe(terminalId, (chunk) => term.write(chunk));
    const onData = term.onData((data) => transmitRef.current(data));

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

  // Buttons must not take focus from the terminal, or the keyboard drops.
  const keepFocus = (e: React.PointerEvent | React.MouseEvent) => e.preventDefault();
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
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-border bg-card px-1.5 py-1 scrollbar-none">
          <button
            onPointerDown={keepFocus}
            onClick={() => {
              haptics.selection();
              setCtrlHeld(!ctrlRef.current);
            }}
            aria-pressed={ctrl}
            className={cn(
              "m-pressable h-9 min-w-11 shrink-0 rounded-lg px-2.5 font-mono text-[13px]",
              ctrl ? "bg-primary text-primary-foreground" : "bg-muted text-foreground"
            )}
          >
            ctrl
          </button>
          {KEYS.map((key) => (
            <button
              key={key.label}
              onPointerDown={keepFocus}
              onClick={() => press(key.data)}
              aria-label={key.aria ?? key.label}
              className="m-pressable h-9 min-w-9 shrink-0 rounded-lg bg-muted px-2.5 font-mono text-[13px] text-foreground"
            >
              {key.label}
            </button>
          ))}
          {ARROWS.map(({ icon: Icon, data, aria }) => (
            <button
              key={aria}
              onPointerDown={keepFocus}
              onClick={() => press(data)}
              aria-label={aria}
              className="m-pressable flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground"
            >
              <Icon className="size-4" />
            </button>
          ))}
          <div className="flex-1" />
          <button
            onClick={() => {
              // Whatever holds the keyboard: this terminal, or a field beside it.
              termRef.current?.blur();
              (document.activeElement as HTMLElement | null)?.blur?.();
            }}
            aria-label="Hide keyboard"
            className="m-pressable flex h-9 w-10 shrink-0 items-center justify-center rounded-lg text-muted-foreground"
          >
            <KeyboardOff className="size-[18px]" />
          </button>
        </div>
      )}
    </div>
  );
});

export default RemoteXterm;
