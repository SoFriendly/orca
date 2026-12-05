import { useLayoutEffect } from "react";
import { createPortal } from "react-dom";
import { MousePointer2 } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { nativeChrome } from "../native/chrome";
import { haptics, keyTap } from "../lib/platform";
import { setPointerMode, usePointerMode } from "../lib/pointingStick";

const position = { x: 0, y: 0, handleX: 0, handleY: 0 };
// UIKit can outlive a page reload. Start each document beyond its predecessor's revisions.
let pointerRevision = Math.floor(performance.timeOrigin * 1000);
type Touch = { phase: "down" | "move" | "up" | "cancel"; x: number; y: number };
function touch(phase: Touch["phase"], x: number, y: number) {
  window.dispatchEvent(new CustomEvent<Touch>("tailtop-mouse-touch", { detail: { phase, x, y } }));
}

async function clickAtCursor(secondary = false) {
  if (!usePointerMode.getState().active) return;
  const { x, y } = position;
  if (nativeChrome) {
    const revision = pointerRevision;
    const handled = await invoke("native_pointer", { ...position, revision, action: secondary ? "secondary" : "click" });
    if (handled || revision !== pointerRevision || !usePointerMode.getState().active) return;
  }
  const target = document.elementsFromPoint(x, y).find(el => !el.closest("#mobile-mouse-handle"));
  if (!target) return;
  const init = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: secondary ? 2 : 0 };
  if (secondary) {
    target.dispatchEvent(new MouseEvent("contextmenu", init));
  } else if (target.closest(".xterm") || (target.closest("[data-pointer-tab]") && !target.closest("button"))) {
    for (const type of ["pointerdown", "pointerup"])
      target.dispatchEvent(new PointerEvent(type, { ...init, pointerType: "touch", pointerId: 1, isPrimary: true }));
  } else {
    target.closest<HTMLElement>("input,textarea,[contenteditable=true]")?.focus();
    target.dispatchEvent(new MouseEvent("click", init));
  }
}

export function MouseCursor() {
  const active = usePointerMode(s => s.active);
  useLayoutEffect(() => {
    if (!active) return;
    const revision = ++pointerRevision;
    let frame = 0;
    const dock = document.querySelector(".m-shortcut-dock");
    function draw(x: number, y: number) {
      const width = window.visualViewport?.width ?? innerWidth;
      const height = window.visualViewport?.height ?? innerHeight;
      position.x = Math.max(1, Math.min(width - 2, x));
      position.y = Math.max(1, Math.min(height - 2, y));
      position.handleX = Math.max(22, Math.min(width - 22, position.x + 32));
      const bottom = Math.min(height, dock?.getBoundingClientRect().top ?? height);
      // Stop the grip at the dock edge so the mouse toggle always accepts a tap.
      const below = position.y + 36;
      position.handleY = Math.max(22, Math.min(bottom - 22, below));
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (nativeChrome) {
          void invoke("native_pointer", { ...position, revision, action: "move" });
        } else {
          const cursor = document.getElementById("mobile-mouse-cursor");
          const handle = document.getElementById("mobile-mouse-handle");
          if (cursor) cursor.style.transform = `translate3d(${position.x}px,${position.y}px,0)`;
          if (handle) handle.style.transform = `translate3d(${position.handleX - 22}px,${position.handleY - 22}px,0)`;
        }
      });
    }
    const resize = () => draw(position.x || innerWidth / 2, position.y || innerHeight / 2);
    resize();
    const observer = new ResizeObserver(resize);
    if (dock) observer.observe(dock);
    let press: { x: number; y: number; tipX: number; tipY: number; dragged: boolean; held: boolean } | undefined;
    let timer: ReturnType<typeof setTimeout>;
    function stop() { clearTimeout(timer); press = undefined; }
    function click() { haptics.selection(); void clickAtCursor(); }
    function gesture(event: Event) {
      const { phase, x, y } = (event as CustomEvent<Touch>).detail;
      if (phase === "down") {
        stop();
        press = { x, y, tipX: position.x, tipY: position.y, dragged: false, held: false };
        timer = setTimeout(() => {
          if (!press) return;
          press.held = true;
          haptics.selection();
          void clickAtCursor(true);
        }, 500);
      } else if (phase === "cancel") stop();
      else if (press) {
        const dx = x - press.x, dy = y - press.y;
        if (!press.held && (press.dragged || Math.hypot(dx, dy) >= 5)) {
          clearTimeout(timer);
          press.dragged = true;
          draw(press.tipX + dx, press.tipY + dy);
        }
        if (phase === "up") {
          if (!press.dragged && !press.held) click();
          stop();
        }
      }
    }
    window.addEventListener("tailtop-mouse-touch", gesture);
    window.addEventListener("tailtop-mouse-click", click);
    window.addEventListener("blur", stop);
    window.visualViewport?.addEventListener("resize", resize);
    return () => {
      stop();
      observer.disconnect();
      window.removeEventListener("tailtop-mouse-touch", gesture);
      window.removeEventListener("tailtop-mouse-click", click);
      window.removeEventListener("blur", stop);
      window.visualViewport?.removeEventListener("resize", resize);
      cancelAnimationFrame(frame);
      if (nativeChrome) void invoke("native_pointer", { ...position, revision: ++pointerRevision, action: "hide" });
    };
  }, [active]);
  if (!active || nativeChrome) return null;
  return createPortal(<>
    <MousePointer2 id="mobile-mouse-cursor" aria-hidden className="pointer-events-none fixed left-0 top-0 z-[110] size-6 fill-black stroke-white drop-shadow" />
    <button id="mobile-mouse-handle" aria-label="Mouse handle" title="Drag to move. Tap to click. Hold to right-click."
      className="fixed left-0 top-0 z-[110] grid size-11 touch-none select-none place-items-center"
      onPointerDown={e => { if (e.isPrimary) { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); touch("down", e.clientX, e.clientY); } }}
      onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) touch("move", e.clientX, e.clientY); }}
      onPointerUp={e => { if (e.isPrimary) touch("up", e.clientX, e.clientY); }}
      onLostPointerCapture={() => touch("cancel", 0, 0)}
      onContextMenu={e => e.preventDefault()}
      onClick={e => { if (!e.detail) void clickAtCursor(); }}>
      <span className="size-8 rounded-full border-[1.5px] border-white/75 bg-black/50 shadow-sm" />
    </button>
  </>, document.body);
}

export function MouseToggle() {
  const active = usePointerMode(s => s.active);
  return <button type="button" aria-label="Mouse" aria-pressed={active}
    title={active ? "Turn mouse off" : "Turn mouse on"}
    className={`m-capsule-key ${active ? "m-capsule-key-on" : ""}`}
    {...keyTap(() => { setPointerMode(!usePointerMode.getState().active); haptics.selection(); })}>
    <svg viewBox="0 0 28 28" className="size-7" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
      <rect x="5" y="2" width="18" height="24" rx="9" />
      <path d="M14 6v6" strokeLinecap="round" />
    </svg>
  </button>;
}
