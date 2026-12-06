import { ArrowUp } from "lucide-react";
import { createPortal } from "react-dom";
import { useContext, useEffect, useRef, useState } from "react";

import { CommandKey, ShortcutDock, ShortcutNavigation } from "./ShortcutNavigation";
import { readClipboard } from "../lib/platform";
import { takeCommand, useUiStore } from "../stores/uiStore";
import { macKey, surface, type Viewer } from "../lib/desktopSurface";
import { useConnectionStore } from "../stores/connectionStore";
import { isImageFilePath } from "@/lib/fileLinks";

function FileImage({ path, title }: { path: string; title: string }) {
  const invoke = useConnectionStore(s => s.invoke);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    invoke<{ mime: string; base64: string }>("read_file_base64", { path })
      .then(file => { if (active) setUrl(`data:${file.mime};base64,${file.base64}`); })
      .catch(err => { if (active) setError(String(err)); });
    return () => { active = false; };
  }, [invoke, path]);
  return <div className="flex min-h-0 flex-1 items-center justify-center p-2">
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p>
      : url ? <img src={url} alt={title} className="max-h-full max-w-full object-contain"
          onError={() => setError("This image could not be displayed.")} />
      : <p role="status" className="text-sm text-muted-foreground">Opening image…</p>}
  </div>;
}

export function MacWindowViewer({ viewer }: { viewer: Viewer }) {
  const dock = useContext(ShortcutDock);
  const sheet = useUiStore((s) => s.sheet);
  const keyboard = useRef<HTMLInputElement>(null);
  const status = useConnectionStore((s) => s.status);
  const [frame, setFrame] = useState("");
  const [error, setError] = useState("");
  const [text, setText] = useState("");
  const start = useRef<{ x: number; y: number } | null>(null);
  const id = viewer?.window?.id;
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let sequence = 0;
    setFrame("");
    setError("");
    setText("");
    if (!id || status !== "connected") return;
    const refresh = async () => {
      try {
        if (!document.hidden) {
          const result = await surface<{ jpeg: string; sequence: number }>(
            "frame",
            { window: id, sequence },
          );
          if (!active) return;
          sequence = result.sequence;
          if (result.jpeg) setFrame("data:image/jpeg;base64," + result.jpeg);
        }
        if (active) timer = setTimeout(refresh, 220);
      } catch (e) {
        if (active) setError(String(e));
      }
    };
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [id, status]);
  const input = (action: string, params: Record<string, unknown>) => {
    void surface(action, { window: id, ...params }).catch((e) =>
      setError(String(e)),
    );
  };
  if (viewer.movie) {
    return <div className="flex min-h-0 flex-1 items-center justify-center bg-black p-2">
      {viewer.error || error ? <p role="alert" className="text-sm text-destructive">{viewer.error || error}</p>
        : viewer.movie.url ? <video src={viewer.movie.url} controls playsInline preload="metadata"
            aria-label={viewer.title} className="h-full w-full object-contain"
            onError={() => setError("This video could not be played on this device.")} />
        : <p role="status" className="text-sm text-white">Loading video · {viewer.movie.percent}%</p>}
    </div>;
  }
  if ((viewer.error || (error && !frame)) && viewer.filePath && isImageFilePath(viewer.filePath)) {
    return <FileImage key={viewer.filePath} path={viewer.filePath} title={viewer.title} />;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
      {(viewer?.error || error) && (
        <p role="alert" className="text-sm text-destructive">
          {viewer?.error || error}
        </p>
      )}
      {frame ? (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black">
          <img
            alt={viewer?.title}
            draggable={false}
            src={frame}
            className="block max-h-full max-w-full touch-none object-contain"
            onContextMenu={(e) => {
              e.preventDefault();
              start.current = null;
              const rect = e.currentTarget.getBoundingClientRect();
              input("click", { button: "right", x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height });
            }}
            onClick={(e) => {
              if (e.detail !== 0) return;
              const rect = e.currentTarget.getBoundingClientRect();
              input("click", {
                x: (e.clientX - rect.left) / rect.width,
                y: (e.clientY - rect.top) / rect.height,
              });
            }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              start.current = { x: e.clientX, y: e.clientY };
            }}
            onPointerCancel={() => {
              start.current = null;
            }}
            onPointerUp={(e) => {
              const down = start.current;
              start.current = null;
              if (!down) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const dx = e.clientX - down.x,
                dy = e.clientY - down.y;
              if (Math.hypot(dx, dy) > 8) input("scroll", { dx, dy });
              else
                input("click", {
                  x: Math.max(
                    0,
                    Math.min(1, (e.clientX - rect.left) / rect.width),
                  ),
                  y: Math.max(
                    0,
                    Math.min(1, (e.clientY - rect.top) / rect.height),
                  ),
                });
            }}
          />
        </div>
      ) : (
        !viewer?.error &&
        !error && (
          <p role="status" className="p-3 text-sm text-muted-foreground">
            Opening Mac window…
          </p>
        )
      )}
      {id && dock && !sheet && createPortal(
        <div className="m-mac-shortcuts m-capsule-bar flex items-center gap-2 px-2 py-1.5">
          <div role="group" aria-label="Mac shortcuts" className="m-capsule m-mac-keys">
            <CommandKey onArm={() => keyboard.current?.focus()} />
            {([["esc", "escape"], ["tab", "tab"], ["⌫", "backspace"], ["↵", "return"]] as const).map(([label, key]) => (
              <button key={key} className="m-capsule-key" aria-label={key}
                onClick={() => void macKey(id, key).catch(e => setError(String(e)))}>
                {label}
              </button>
            ))}
            <button className="m-capsule-key" onClick={() => void readClipboard().then(value => {
              if (value) input("text", { text: value });
            }).catch(e => setError(String(e)))}>Paste</button>
          </div>
          <form
            className="m-capsule min-w-0 flex-1 focus-within:ring-1 focus-within:ring-primary/60"
            onSubmit={(e) => {
              e.preventDefault();
              if (text) input("text", { text });
              setText("");
            }}
          >
            <input
              ref={keyboard}
              data-mac-keyboard
              className="h-full min-w-0 flex-1 rounded-full bg-transparent pl-3.5 pr-1 text-base text-foreground outline-none placeholder:text-muted-foreground"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="send"
              aria-label="Type in Mac window"
              placeholder="Type on Mac"
              value={text}
              onKeyDown={e => {
                if (!useUiStore.getState().cmd || e.nativeEvent.isComposing) return;
                const special: Record<string, string> = { Enter: "return", Backspace: "backspace", Escape: "escape", Tab: "tab", ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };
                if (special[e.key]) {
                  e.preventDefault();
                  void macKey(id, special[e.key]).catch(e => setError(String(e)));
                } else if (e.key.length === 1) {
                  e.preventDefault();
                  takeCommand();
                  input("text", { text: e.key, modifiers: ["command"] });
                }
              }}
              onChange={e => {
                const typed = (e.nativeEvent as InputEvent).data;
                if (typed?.length === 1 && takeCommand()) input("text", { text: typed, modifiers: ["command"] });
                else setText(e.target.value);
              }}
            />
            <button
              type="submit"
              aria-label="Send to Mac"
              disabled={!text}
              onMouseDown={(e) => e.preventDefault()}
              className="m-pressable grid size-11 shrink-0 place-items-center rounded-full text-primary-foreground disabled:text-muted-foreground"
            >
              <span className={`grid size-8 place-items-center rounded-full ${text ? "bg-primary" : "bg-muted"}`}>
                <ArrowUp aria-hidden className="size-5" strokeWidth={2.5} />
              </span>
            </button>
          </form>
          <ShortcutNavigation onKeyboard={() => keyboard.current?.focus()} onArrow={sequence => {
            const keys: Record<string, string> = { A: "up", B: "down", C: "right", D: "left" };
            void macKey(id, keys[sequence.slice(-1)]).catch(e => setError(String(e)));
          }} />
        </div>,
        dock
      )}
    </div>
  );
}
