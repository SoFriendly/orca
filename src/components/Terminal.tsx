import { resolveTerminalLink } from "@/lib/terminalLabel";
import { useEffect, useRef, useState, useCallback } from "react";
import { Terminal as XTerm, ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { ImageAddon } from "@xterm/addon-image";
import { KittyUnicodeAddon } from "@/lib/kittyUnicodeAddon";
import { watchTerminalPdf } from "@/lib/terminalPdf";
import { parseFileUri } from "@/lib/fileLinks";
import { invoke } from "@tauri-apps/api/core";
import { DELETE_INPUT_LINE, isTerminalProbeReply } from "@/lib/terminalSessions";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useSettingsStore } from "@/stores/settingsStore";
import { FilePathLinkProvider, HoveredLinkInfo } from "@/utils/terminalLinkProvider";
import { hslToHex, THEME_DEFAULTS } from "@/lib/colorUtils";
import { unwrapSelection } from "@/lib/unwrapSelection";
import { toast } from "sonner";
import { ExternalLink, FolderOpen, Copy, SquareTerminal } from "lucide-react";
import "@xterm/xterm/css/xterm.css";

// Compute background colors from CSS variables to ensure they match
const IS_MACOS = navigator.platform.toUpperCase().includes("MAC");
const BG_SUFFIX = IS_MACOS ? "00" : ""; // Transparent on macOS (vibrancy), opaque elsewhere
const THEME_BACKGROUNDS = {
  dark: hslToHex(THEME_DEFAULTS.dark.card) + BG_SUFFIX,
  tokyo: hslToHex(THEME_DEFAULTS.tokyo.card) + BG_SUFFIX,
  light: hslToHex(THEME_DEFAULTS.light.card) + BG_SUFFIX,
};

interface TerminalProps {
  id?: string;
  projectId?: string;
  title?: string;
  command?: string;
  args?: string[];
  cwd: string;
  onTerminalReady?: (terminalId: string) => void;
  onCwdChange?: (newCwd: string) => void;
  visible?: boolean;
  autoFocusOnWindowFocus?: boolean;
  isAssistant?: boolean;
}

const TERMINAL_THEMES: Record<string, ITheme> = {
  dark: {
    background: THEME_BACKGROUNDS.dark,
    foreground: "#e0e0e0",
    cursor: "#FF6B00",
    cursorAccent: THEME_BACKGROUNDS.dark,
    selectionBackground: "#FF6B0040",
    black: "#000000",
    red: "#ff5555",
    green: "#50fa7b",
    yellow: "#f1fa8c",
    blue: "#6272a4",
    magenta: "#ff79c6",
    cyan: "#8be9fd",
    white: "#f8f8f2",
    brightBlack: "#6272a4",
    brightRed: "#ff6e6e",
    brightGreen: "#69ff94",
    brightYellow: "#ffffa5",
    brightBlue: "#d6acff",
    brightMagenta: "#ff92df",
    brightCyan: "#a4ffff",
    brightWhite: "#ffffff",
  },
  tokyo: {
    background: THEME_BACKGROUNDS.tokyo,
    foreground: "#c0caf5",
    cursor: "#7aa2f7",
    cursorAccent: THEME_BACKGROUNDS.tokyo,
    selectionBackground: "#7aa2f740",
    black: "#15161e",
    red: "#f7768e",
    green: "#9ece6a",
    yellow: "#e0af68",
    blue: "#7aa2f7",
    magenta: "#bb9af7",
    cyan: "#7dcfff",
    white: "#a9b1d6",
    brightBlack: "#414868",
    brightRed: "#f7768e",
    brightGreen: "#9ece6a",
    brightYellow: "#e0af68",
    brightBlue: "#7aa2f7",
    brightMagenta: "#bb9af7",
    brightCyan: "#7dcfff",
    brightWhite: "#c0caf5",
  },
  light: {
    background: THEME_BACKGROUNDS.light,
    foreground: "#383a42",
    cursor: "#526eff",
    cursorAccent: THEME_BACKGROUNDS.light,
    selectionBackground: "#526eff30",
    black: "#383a42",
    red: "#e45649",
    green: "#50a14f",
    yellow: "#c18401",
    blue: "#4078f2",
    magenta: "#a626a4",
    cyan: "#0184bc",
    white: "#fafafa",
    brightBlack: "#a0a1a7",
    brightRed: "#e06c75",
    brightGreen: "#98c379",
    brightYellow: "#d19a66",
    brightBlue: "#61afef",
    brightMagenta: "#c678dd",
    brightCyan: "#56b6c2",
    brightWhite: "#ffffff",
  },
};

export default function Terminal({ id, projectId, title, command = "", args, cwd, onTerminalReady, onCwdChange, visible = true, autoFocusOnWindowFocus = false, isAssistant }: TerminalProps) {
  const [pdfPath, setPdfPath] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<XTerm | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const linkProviderRef = useRef<FilePathLinkProvider | null>(null);
  const syncPtySizeRef = useRef<((force?: boolean) => void) | null>(null);
  const [terminalId, setTerminalId] = useState<string | null>(null);
  const mountedRef = useRef(false);
  const hasInitializedRef = useRef(false);
  const theme = useSettingsStore((state) => state.theme);
  const customTheme = useSettingsStore((state) => state.customTheme);
  const preferredEditor = useSettingsStore((state) => state.preferredEditor);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    link: HoveredLinkInfo;
  } | null>(null);
  const [webLinkMenu, setWebLinkMenu] = useState<{
    x: number;
    y: number;
    url: string;
  } | null>(null);
  const hoveredWebLinkRef = useRef<string | null>(null);
  const hoveredFileLinkRef = useRef<HoveredLinkInfo | null>(null);

  const onCwdChangeRef = useRef(onCwdChange);
  useEffect(() => { onCwdChangeRef.current = onCwdChange; }, [onCwdChange]);

  const getTerminalTheme = useCallback((): ITheme => {
    if (theme === "custom" && customTheme) {
      const baseTheme = TERMINAL_THEMES[customTheme.baseTheme] || TERMINAL_THEMES.dark;
      const bg = customTheme.colors.card + BG_SUFFIX;
      return { ...baseTheme, background: bg, cursorAccent: bg };
    }
    return TERMINAL_THEMES[theme] || TERMINAL_THEMES.dark;
  }, [theme, customTheme]);

  const extractOsc7Path = useCallback((data: string): string | null => {
    const match = data.match(/\x1b\]7;file:\/\/[^/]*([^\x07\x1b]+)(?:\x07|\x1b\\)/);
    if (match?.[1]) {
      try { return decodeURIComponent(match[1]); } catch { return match[1]; }
    }
    return null;
  }, []);

  // Context menu handlers
  const handleContextMenu = useCallback((e: MouseEvent) => {
    const link = hoveredFileLinkRef.current ?? linkProviderRef.current?.getHoveredLink();
    if (link) {
      e.preventDefault();
      setContextMenu({ x: e.clientX, y: e.clientY, link });
      return;
    }
    const webLink = hoveredWebLinkRef.current;
    if (webLink) {
      e.preventDefault();
      setWebLinkMenu({ x: e.clientX, y: e.clientY, url: webLink });
    }
  }, []);

  const closeContextMenu = useCallback(() => { setContextMenu(null); setWebLinkMenu(null); }, []);

  const handleOpenFile = useCallback((link: HoveredLinkInfo) => {
    invoke("open_file_in_editor", {
      path: link.fullPath,
      line: link.line ?? null,
      column: link.column ?? null,
    }).catch((err) => {
      console.error("Failed to open file in editor:", err);
      toast.error(`Could not open file: ${err}`);
      invoke("reveal_in_file_manager", { path: link.fullPath }).catch(console.error);
    });
    closeContextMenu();
  }, [closeContextMenu]);

  const handleRevealInFileManager = useCallback((link: HoveredLinkInfo) => {
    invoke("reveal_in_file_manager", { path: link.fullPath }).catch((err) => {
      console.error("Failed to reveal in file manager:", err);
      toast.error(`Could not reveal in Finder: ${err}`);
    });
    closeContextMenu();
  }, [closeContextMenu]);

  const handleCopyPath = useCallback((link: HoveredLinkInfo) => {
    navigator.clipboard.writeText(link.fullPath);
    toast.success("Path copied to clipboard");
    closeContextMenu();
  }, [closeContextMenu]);

  const handleOpenInEditor = useCallback((link: HoveredLinkInfo) => {
    if (!preferredEditor) {
      toast.error("No preferred editor set. Configure it in Settings.");
      closeContextMenu();
      return;
    }

    const fileName = link.fullPath.split("/").pop() || link.fullPath;
    const title = `${preferredEditor} - ${fileName}`;
    const editorCwd = link.fullPath.substring(0, link.fullPath.lastIndexOf("/"));

    try {
      const params = new URLSearchParams({
        editor: preferredEditor,
        file: link.fullPath,
        cwd: editorCwd,
        title,
      });

      const webview = new WebviewWindow(`editor-${Date.now()}`, {
        url: `/terminal?${params.toString()}`,
        title,
        width: 900,
        height: 600,
        center: true,
        titleBarStyle: "overlay",
        hiddenTitle: true,
        visible: true,
      });

      webview.once("tauri://error", (e) => {
        console.error("Failed to create editor window:", e);
        toast.error(`Failed to open ${preferredEditor}`);
      });
    } catch (err) {
      toast.error(`Failed to open ${preferredEditor}: ${err}`);
    }
    closeContextMenu();
  }, [preferredEditor, closeContextMenu]);

  // Platform-specific label
  const getRevealLabel = useCallback(() => {
    const platform = navigator.platform.toUpperCase();
    if (platform.indexOf('MAC') >= 0) return 'Reveal in Finder';
    if (platform.indexOf('WIN') >= 0) return 'Show in Explorer';
    return 'Show in File Manager';
  }, []);

  // Initialize terminal - once when first visible
  useEffect(() => {
    // Already initialized? Don't re-init
    if (hasInitializedRef.current) return;

    // Not visible yet? Wait until we become visible
    if (!visible) return;

    let cancelled = false;

    const initialize = async () => {
      const container = containerRef.current;
      if (!container || cancelled) return;

      // Wait for dimensions
      let waitCount = 0;
      while ((container.offsetWidth === 0 || container.offsetHeight === 0) && waitCount < 100 && !cancelled) {
        await new Promise(r => setTimeout(r, 50));
        waitCount++;
      }
      if (cancelled) return;

      // Load all four bundled font faces first. They're lazy (@font-face), and the WebGL
      // glyph atlas permanently caches whatever fallback glyph it drew before a face arrived,
      // leaving bold/italic text with a mix of two fonts.
      await Promise.all(["", "bold ", "italic ", "bold italic "].map(
        (style) => document.fonts.load(`${style}13px "MesloLGS NF"`),
      )).catch(() => {});
      if (cancelled) return;

      // Create xterm
      const terminal = new XTerm({
        theme: getTerminalTheme(),
        fontFamily: '"MesloLGS NF", "Hack Nerd Font", "FiraCode Nerd Font", "JetBrains Mono", "Fira Code", "SF Mono", "Menlo", monospace',
        fontSize: 13, lineHeight: 1.2, cursorBlink: false, cursorStyle: "bar",
        allowProposedApi: true, allowTransparency: IS_MACOS, scrollback: 5000,
        fastScrollSensitivity: 5, smoothScrollDuration: 0,
        // OSC 8 hyperlinks: handles both web URLs and `file://` links (including #L10-L20).
        linkHandler: {
          allowNonHttpProtocols: true,
          activate: (e, uri) => {
            if (!(IS_MACOS ? e.metaKey : e.ctrlKey)) return;
            const file = parseFileUri(uri);
            if (file) {
              invoke("open_file_in_editor", {
                path: file.path,
                line: file.line ?? null,
                column: file.column ?? null,
              }).catch((err) => {
                console.error("[Terminal] Failed to open file link:", file.path, err);
                toast.error(`Could not open file: ${err}`);
                invoke("reveal_in_file_manager", { path: file.path }).catch(() => {});
              });
              return;
            }
            if (!/^https?:\/\//i.test(uri)) return;
            openUrl(uri).catch((err) => {
              console.error("[Terminal] Failed to open URL:", uri, err);
              navigator.clipboard.writeText(uri).catch(() => {});
            });
          },
          hover: (_e, uri) => {
            const file = parseFileUri(uri);
            if (file) {
              hoveredFileLinkRef.current = {
                path: file.path,
                fullPath: file.path,
                line: file.line,
                column: file.column,
              };
              hoveredWebLinkRef.current = null;
            } else {
              hoveredFileLinkRef.current = null;
              hoveredWebLinkRef.current = /^https?:\/\//i.test(uri) ? uri : null;
            }
          },
          leave: () => {
            hoveredFileLinkRef.current = null;
            hoveredWebLinkRef.current = null;
          },
        },
      });

      const fitAddon = new FitAddon();
      terminal.loadAddon(fitAddon);
      // Clean trailing chars that terminal text appends but aren't part of URLs
      const cleanWebUri = (uri: string) => {
        let clean = uri.replace(/[)>\].,;:!?'"]+$/, '');
        const open = (clean.match(/\(/g) || []).length;
        const close = (clean.match(/\)/g) || []).length;
        if (close > open) clean = clean.replace(/\)+$/, (m) => m.slice(0, m.length - (close - open)));
        return clean;
      };
      terminal.loadAddon(new WebLinksAddon((e, uri) => {
        const isMac = navigator.platform.toUpperCase().includes('MAC');
        if (isMac ? e.metaKey : e.ctrlKey) {
          const cleanUri = cleanWebUri(uri);
          openUrl(cleanUri).catch((err) => {
            console.error("[Terminal] Failed to open URL:", cleanUri, err);
            navigator.clipboard.writeText(cleanUri).catch(() => {});
          });
        }
      }, {
        hover: (_e, uri) => { hoveredWebLinkRef.current = cleanWebUri(uri); },
        leave: () => { hoveredWebLinkRef.current = null; },
      }));
      terminal.loadAddon(new Unicode11Addon());
      terminal.unicode.activeVersion = "11";
      terminal.loadAddon(new ImageAddon()); // Sixel, iTerm2 inline images (OSC 1337), direct Kitty graphics
      terminal.loadAddon(new KittyUnicodeAddon()); // Kitty Unicode Placeholders (U=1 + U+10EEEE) for Claude & Antigravity
      terminal.open(container);
      const pdfWatcher = watchTerminalPdf(terminal, setPdfPath);
      const linkProvider = new FilePathLinkProvider(terminal, cwd, 100, (msg) => toast.error(msg));
      linkProviderRef.current = linkProvider;
      terminal.registerLinkProvider(linkProvider);
      terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
        for (const p of params) if (p === 1004 || (Array.isArray(p) && p.includes(1004))) return true;
        return false;
      });

      // XTVERSION (CSI > q). xterm.js doesn't answer it at all, and Claude Code only draws
      // inline images (OSC 1337, handled by ImageAddon) when the reply names iTerm2 >= 3.5.
      // ponytail: claims to be iTerm2; switch to an honest name if Claude Code gains a
      // force flag for the iTerm2 protocol or xterm.js gains Kitty unicode placeholders.
      terminal.parser.registerCsiHandler({ prefix: ">", final: "q" }, () => {
        terminal.input("\x1bP>|iTerm2 3.6.0\x1b\\", false);
        return true;
      });

      // Detect repaint transactions (mode 2026 synchronized updates + CSI 3J clear scrollback)
      // Claude Code wraps screen redraws in these — scroll to bottom when the transaction ends
      let inSyncTransaction = false;
      let inRepaintTransaction = false;
      let lastClearScrollbackTs = 0;
      terminal.parser.registerCsiHandler({ final: "J" }, (params) => {
        if (params[0] === 3) {
          lastClearScrollbackTs = Date.now();
          if (inSyncTransaction) inRepaintTransaction = true;
        }
        return false;
      });
      terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
        if (params[0] === 2026) inSyncTransaction = true;
        return false;
      });
      terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
        if (params[0] === 2026) {
          inSyncTransaction = false;
          const wasRepaint = inRepaintTransaction;
          inRepaintTransaction = false;
          if (wasRepaint && Date.now() - lastClearScrollbackTs <= 2000) {
            setTimeout(() => terminal.scrollToBottom(), 20);
          }
        }
        return false;
      });

      try { const webgl = new WebglAddon(); webgl.onContextLoss(() => webgl.dispose()); terminal.loadAddon(webgl); } catch {}

      // Assistant TUIs hard-wrap their output, so rejoin those lines when copying
      const copyText = () => {
        const s = terminal.getSelection();
        return isAssistant ? unwrapSelection(s, terminal.cols, terminal.getSelectionPosition()?.start.x ?? 0) : s;
      };
      // Capture on the container so this runs before xterm's own copy handler (macOS Cmd+C)
      const handleCopy = (e: ClipboardEvent) => {
        if (!isAssistant || !terminal.hasSelection() || !e.clipboardData) return;
        e.clipboardData.setData("text/plain", copyText());
        e.preventDefault();
        e.stopImmediatePropagation();
      };
      container.addEventListener("copy", handleCopy, true);

      // Keyboard shortcuts
      terminal.attachCustomKeyEventHandler((e) => {
        const isMac = navigator.platform.toUpperCase().includes('MAC');
        const modifier = isMac ? e.metaKey : e.ctrlKey;
        if (modifier && e.key >= '1' && e.key <= '9') return true;
        if (e.type === 'keydown') {
          if (e.shiftKey && e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); terminal.input('\n'); return false; }
          if (!isMac && e.ctrlKey && e.key === 'c') { const s = copyText(); if (s) { navigator.clipboard.writeText(s); return false; } return true; }
          if (!isMac && e.ctrlKey && e.key === 'v') return true;
          if (isMac) {
            if (e.metaKey && e.key === 'Backspace') { e.preventDefault(); terminal.input(DELETE_INPUT_LINE); return false; }
            if (e.metaKey && e.key === 'ArrowLeft') { terminal.input('\x01'); return false; }
            if (e.metaKey && e.key === 'ArrowRight') { terminal.input('\x05'); return false; }
            if (e.altKey && e.key === 'Backspace') { terminal.input('\x17'); return false; }
            if (e.altKey && e.key === 'ArrowLeft') { terminal.input('\x1bb'); return false; }
            if (e.altKey && e.key === 'ArrowRight') { terminal.input('\x1bf'); return false; }
            if (e.metaKey && e.key === 'k') { terminal.clear(); return false; }
            if (e.metaKey && (e.key === 'c' || e.key === 'v')) return true;
          }
        }
        return true;
      });

      if (cancelled) { terminal.dispose(); return; }

      terminalRef.current = terminal;
      fitAddonRef.current = fitAddon;
      hasInitializedRef.current = true;

      await new Promise(r => requestAnimationFrame(r));
      await new Promise(r => requestAnimationFrame(r));
      if (!mountedRef.current) { terminal.dispose(); terminalRef.current = null; fitAddonRef.current = null; return; }

      try { fitAddon.fit(); } catch {}
      const cols = terminal.cols >= 5 ? terminal.cols : 80;
      const rows = terminal.rows >= 2 ? terminal.rows : 24;

      // Spawn PTY
      let activeId: string;
      if (id) {
        activeId = id;
      } else {
        try {
          activeId = await invoke<string>("spawn_terminal", { shell: command, cwd, projectId, title, cols, rows, args: args || null, isAssistant: isAssistant || null });
        } catch (e) {
          console.error("[Terminal] Spawn failed:", e);
          terminal.dispose(); terminalRef.current = null; fitAddonRef.current = null;
          return;
        }
      }

      if (!mountedRef.current) {
        if (!id) invoke("kill_terminal", { id: activeId }).catch(() => {});
        terminal.dispose(); terminalRef.current = null; fitAddonRef.current = null;
        return;
      }

      setTerminalId(activeId);
      onTerminalReady?.(activeId);

      // Connect PTY output
      let replayed = false;
      const unlisten = await getCurrentWindow().listen<string | { replay: string }>(`terminal-output-${activeId}`, ({ payload }) => {
        if (typeof payload === "string") {
          if (!replayed) return;
        } else {
          if (replayed) return;
          replayed = true;
        }
        const bin = atob(typeof payload === "string" ? payload : payload.replay);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        if (onCwdChangeRef.current) { const p = extractOsc7Path(bin); if (p) onCwdChangeRef.current(p); }
        terminal.write(bytes);
      });

      if (!mountedRef.current) {
        unlisten();
        terminal.dispose();
        if (!id) invoke("kill_terminal", { id: activeId }).catch(() => {});
        return;
      }
      invoke("replay_terminal", { id: activeId }).catch(() => {});
      if (id) invoke("resize_terminal", { id, cols, rows, passive: true }).catch(() => {});

      // Record commands to project history.
      // On Enter, read the terminal buffer line at the cursor and strip the prompt.
      // This works regardless of how input arrived (typed, pasted, shell history).
      const dataDisposable = terminal.onData((data) => {
        invoke("write_terminal", { id: activeId, data, reply: isTerminalProbeReply(data) }).catch(() => {});
        if (isAssistant) return;

        if (data === "\r") {
          const buf = terminal.buffer.active;
          const lineY = buf.baseY + buf.cursorY;

          // Walk backwards to find the start of the logical line (handles wrapped commands)
          let startY = lineY;
          while (startY > 0) {
            const l = buf.getLine(startY);
            if (!l || !l.isWrapped) break;
            startY--;
          }

          // Join all wrapped lines into one logical line
          const parts: string[] = [];
          for (let y = startY; y <= lineY; y++) {
            const l = buf.getLine(y);
            if (l) parts.push(l.translateToString(true));
          }
          const lineText = parts.join('');

          if (lineText) {
            const cmd = lineText.replace(/^.*[$%>#)✗✓❯➜→]\s*(?:[~\/]\S*\s+)?/, "").trim();
            if (cmd) {
              invoke("record_project_command", { command: cmd, projectPath: cwd }).catch(() => {});
            }
          }
        }
      });
      let lastCols = cols, lastRows = rows, fitTimer: ReturnType<typeof setTimeout> | null = null;
      let lastWidth = container.offsetWidth;
      const resizeDisposable = terminal.onResize(({ cols: nextCols, rows: nextRows }) => {
        lastCols = nextCols;
        lastRows = nextRows;
        invoke("resize_terminal", { id: activeId, cols: nextCols, rows: nextRows, passive: true }).catch(() => {});
      });

      const safeFit = (force = false) => {
        try {
          if (container.offsetWidth > 0 && container.offsetHeight > 0) {
            fitAddon.fit();
            if (
              terminal.cols >= 5 &&
              terminal.rows >= 2 &&
              (force || terminal.cols !== lastCols || terminal.rows !== lastRows)
            ) {
              lastCols = terminal.cols; lastRows = terminal.rows;
              invoke("resize_terminal", { id: activeId, cols: terminal.cols, rows: terminal.rows, passive: !force }).catch(() => {});
            }
          }
        } catch {}
      };
      syncPtySizeRef.current = safeFit;
      const debouncedFit = () => { if (fitTimer) clearTimeout(fitTimer); fitTimer = setTimeout(() => safeFit(false), 50); };

      const ro = new ResizeObserver(() => {
        // Only refit on width changes — height changes disrupt scroll position
        const w = container.offsetWidth;
        if (w !== lastWidth) {
          lastWidth = w;
          debouncedFit();
        }
      });
      ro.observe(container);
      window.addEventListener("resize", debouncedFit);
      document.fonts?.addEventListener("loadingdone", debouncedFit);

      const handlePaste = (e: ClipboardEvent) => { e.preventDefault(); const t = e.clipboardData?.getData("text"); if (t) invoke("write_terminal", { id: activeId, data: t }).catch(() => {}); };
      container.addEventListener('paste', handlePaste);
      container.addEventListener('contextmenu', handleContextMenu as EventListener);

      cleanupRef.current = () => {
        if (fitTimer) clearTimeout(fitTimer);
        syncPtySizeRef.current = null;
        pdfWatcher.dispose();
        dataDisposable.dispose(); resizeDisposable.dispose(); ro.disconnect();
        window.removeEventListener("resize", debouncedFit);
        document.fonts?.removeEventListener("loadingdone", debouncedFit);
        container.removeEventListener('paste', handlePaste);
        container.removeEventListener("copy", handleCopy, true);
        container.removeEventListener('contextmenu', handleContextMenu as EventListener);
        unlisten();
        terminal.dispose();
        if (!id) invoke("kill_terminal", { id: activeId }).catch(() => {});
      };
    };

    const timer = setTimeout(initialize, 10);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      // Don't cleanup here - only cancel pending init
      // Actual cleanup happens on unmount via separate effect
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]); // Only re-run when visibility changes

  // Cleanup only on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (cleanupRef.current) {
        cleanupRef.current();
        cleanupRef.current = null;
      }
    };
  }, []);

  // Theme changes
  useEffect(() => { if (terminalRef.current) terminalRef.current.options.theme = getTerminalTheme(); }, [theme, customTheme, getTerminalTheme]);

  // Focus/resize when becoming visible
  useEffect(() => {
    if (visible && terminalRef.current && fitAddonRef.current && terminalId) {
      terminalRef.current.focus();
      const t = setTimeout(() => syncPtySizeRef.current?.(), 100);
      return () => clearTimeout(t);
    }
  }, [visible, terminalId]);

  // Bringing the desktop window forward can focus its input without resizing a phone session.
  useEffect(() => {
    if (!visible || !terminalId) return;
    const unlisten = getCurrentWindow().onFocusChanged(({ payload }) => {
      if (!payload) return;
      if (autoFocusOnWindowFocus && terminalRef.current) terminalRef.current.focus();
    });
    return () => { unlisten.then(fn => fn()); };
  }, [visible, terminalId, autoFocusOnWindowFocus]);


  return (
    <>
      <div className="relative h-full w-full p-1" style={{ transform: "translateZ(0)" }}
        onPointerDown={() => {
          syncPtySizeRef.current?.(true);
        }}
        onClick={() => {
          closeContextMenu();
          terminalRef.current?.focus();
        }}
        onMouseDownCapture={e=>{
          if (e.button!==0 || !e.metaKey || !terminalId || !/codex/i.test([title,command].join(" "))) return;
          const term=terminalRef.current;
          const screen=term?.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
          if (!term || !screen || !screen.width || !screen.height) return;
          const x=Math.floor((e.clientX-screen.left)*term.cols/screen.width);
          const y=Math.floor((e.clientY-screen.top)*term.rows/screen.height);
          if(x<0||x>=term.cols||y<0||y>=term.rows)return;
          const result = resolveTerminalLink(term, x, term.buffer.active.viewportY + y, label =>
            invoke<string[]>("desktop_surface", {request: {action: "resolve", terminal: terminalId, title: "", label}})
          );
          if (!result) return;
          e.preventDefault();e.stopPropagation();
          void result.then(paths=>{
            if(paths.length===1)return invoke("open_in_finder",{path:paths[0]});
            toast.error(paths.length?"This label refers to several files in the conversation.":"No local file is linked to this label.");
          }).catch(err=>toast.error(String(err)));
        }}
        onMouseUp={() => {
          const p = (window as any).__draggedFilePath;
          if (p && terminalId) { invoke("write_terminal", { id: terminalId, data: p + " " }); (window as any).__draggedFilePath = undefined; terminalRef.current?.focus(); }
        }}
        onDragOver={e => e.preventDefault()} onDragEnter={e => e.preventDefault()}>
        {pdfPath && (
          <button type="button" className="absolute right-3 top-10 z-10 rounded border bg-background px-3 py-2 text-sm shadow"
            onClick={(e) => {
              e.stopPropagation();
              invoke("open_in_finder", { path: pdfPath }).catch(err=>toast.error(String(err)));
            }}>Open PDF</button>
        )}
        <div ref={containerRef} className="h-full w-full" style={{ transform: "translateZ(0)" }} />
      </div>

      {/* Context menu for file links */}
      {contextMenu && (
        <>
          <div className="fixed inset-0 z-40" onClick={closeContextMenu} onContextMenu={(e) => { e.preventDefault(); closeContextMenu(); }} />
          <div
            className="fixed z-50 min-w-[8rem] overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md animate-in fade-in-80 zoom-in-95"
            style={{ left: contextMenu.x, top: contextMenu.y }}
          >
            <button
              onClick={() => handleOpenFile(contextMenu.link)}
              className="relative flex w-full cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none hover:bg-accent hover:text-accent-foreground"
            >
              <ExternalLink className="mr-2 h-4 w-4" />
              Open
            </button>
            <button
              onClick={() => handleRevealInFileManager(contextMenu.link)}
              className="relative flex w-full cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none hover:bg-accent hover:text-accent-foreground"
            >
              <FolderOpen className="mr-2 h-4 w-4" />
              {getRevealLabel()}
            </button>
            {preferredEditor && (
              <button
                onClick={() => handleOpenInEditor(contextMenu.link)}
                className="relative flex w-full cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none hover:bg-accent hover:text-accent-foreground"
              >
                <SquareTerminal className="mr-2 h-4 w-4" />
                Open in {preferredEditor}
              </button>
            )}
            <div className="-mx-1 my-1 h-px bg-border" />
            <button
              onClick={() => handleCopyPath(contextMenu.link)}
              className="relative flex w-full cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none hover:bg-accent hover:text-accent-foreground"
            >
              <Copy className="mr-2 h-4 w-4" />
              Copy Path
            </button>
          </div>
        </>
      )}

      {/* Context menu for web links */}
      {webLinkMenu && (
        <>
          <div className="fixed inset-0 z-40" onClick={closeContextMenu} onContextMenu={(e) => { e.preventDefault(); closeContextMenu(); }} />
          <div
            className="fixed z-50 min-w-[8rem] overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md animate-in fade-in-80 zoom-in-95"
            style={{ left: webLinkMenu.x, top: webLinkMenu.y }}
          >
            <button
              onClick={() => { openUrl(webLinkMenu.url).catch(console.error); closeContextMenu(); }}
              className="relative flex w-full cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none hover:bg-accent hover:text-accent-foreground"
            >
              <ExternalLink className="mr-2 h-4 w-4" />
              Open in Browser
            </button>
            <div className="-mx-1 my-1 h-px bg-border" />
            <button
              onClick={() => { navigator.clipboard.writeText(webLinkMenu.url); toast.success("Link copied"); closeContextMenu(); }}
              className="relative flex w-full cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none hover:bg-accent hover:text-accent-foreground"
            >
              <Copy className="mr-2 h-4 w-4" />
              Copy Link
            </button>
          </div>
        </>
      )}
    </>
  );
}
