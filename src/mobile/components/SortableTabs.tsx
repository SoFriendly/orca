// Touch-friendly tab reordering (long-press + drag) and renaming (double-tap,
// long-press menu, or pencil button) shared by Assistant and Terminal tabs.
import { useCallback, useEffect, useRef, useState } from "react";
import { Pencil } from "lucide-react";
import type { TerminalSession } from "@/lib/terminalSessions";
import { cn } from "@/lib/utils";
import { haptics } from "../lib/platform";
import { primaryHex } from "../native/chrome";
import { useNativeSheets, useNativeSheet, type SheetRow } from "../native/sheets";
import { showAlert, useUiStore } from "../stores/uiStore";
import { useTerminalStore } from "../stores/terminalStore";
import { MButton, Sheet, TextInput } from "./ui";

const HOLD_MS = 260;
const SCROLL_SLOP = 8;
const DOUBLE_TAP_MS = 320;

interface DragSession {
  id: string;
  pointerId: number;
  startX: number;
  startY: number;
  /** Tracks anchor along the drag axis; adjusted as swaps occur so the pill never jumps. */
  anchor: number;
  longPressed: boolean;
  moved: boolean;
  scrolled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Pointer-based press-and-hold drag reordering + double-tap rename for a list of tabs.
 * Works for horizontal strips (`axis: "x"`) and vertical sidebars (`axis: "y"`).
 * Normal taps do not steal focus from xterm or drop the iOS keyboard.
 */
export function useSortableTabs({
  orderKey,
  items,
  axis,
  onSelect,
  onLongPress,
  onDoubleTap,
}: {
  orderKey: string;
  items: TerminalSession[];
  axis: "x" | "y";
  onSelect: (id: string) => void;
  onLongPress: (item: TerminalSession) => void;
  onDoubleTap: (item: TerminalSession) => void;
}) {
  const itemRefs = useRef(new Map<string, HTMLElement>());
  const dragRef = useRef<DragSession | null>(null);
  const lastTapRef = useRef<{ id: string; at: number } | null>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOffset, setDragOffset] = useState(0);

  const cleanup = () => {
    const d = dragRef.current;
    if (d?.timer) clearTimeout(d.timer);
    dragRef.current = null;
    setDraggingId(null);
    setDragOffset(0);
  };

  useEffect(() => cleanup, [orderKey]);

  const registerRef = (id: string) => (el: HTMLElement | null) => {
    if (el) itemRefs.current.set(id, el);
    else itemRefs.current.delete(id);
  };

  const swapOrder = (fromIndex: number, toIndex: number) => {
    const current = itemsRef.current.map((t) => t.id);
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex || toIndex >= current.length) return;
    const [moved] = current.splice(fromIndex, 1);
    current.splice(toIndex, 0, moved);
    useUiStore.getState().setTabOrder(orderKey, current);
    haptics.selection();
  };

  const getItemProps = (item: TerminalSession) => ({
    "data-pointer-tab": true,
    onMouseDown: (e: React.MouseEvent) => {
      // Keep xterm / keyboard focused when tapping a tab.
      if (!(e.target as HTMLElement).closest("[data-tab-close]")) e.preventDefault();
    },
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (!e.isPrimary || e.button !== 0) return;
      if ((e.target as HTMLElement).closest("[data-tab-close]")) return;
      cleanup();
      const targetEl = e.currentTarget;
      const pointerId = e.pointerId;
      const startCoord = axis === "x" ? e.clientX : e.clientY;
      const session: DragSession = {
        id: item.id,
        pointerId,
        startX: e.clientX,
        startY: e.clientY,
        anchor: startCoord,
        longPressed: false,
        moved: false,
        scrolled: false,
        timer: null,
      };
      session.timer = setTimeout(() => {
        if (dragRef.current !== session || session.scrolled) return;
        session.longPressed = true;
        session.timer = null;
        try {
          targetEl.setPointerCapture(pointerId);
        } catch {
          // Ignore if pointer already lifted.
        }
        haptics.impact("medium");
        setDraggingId(item.id);
        setDragOffset(0);
      }, HOLD_MS);
      dragRef.current = session;
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      const d = dragRef.current;
      if (!d || d.pointerId !== e.pointerId || d.id !== item.id) return;
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      if (!d.longPressed) {
        if (Math.hypot(dx, dy) > SCROLL_SLOP) {
          d.scrolled = true;
          if (d.timer) {
            clearTimeout(d.timer);
            d.timer = null;
          }
        }
        return;
      }
      e.preventDefault();
      const coord = axis === "x" ? e.clientX : e.clientY;
      const delta = coord - d.anchor;
      if (Math.abs(delta) > 6) d.moved = true;

      const list = itemsRef.current;
      const currentIdx = list.findIndex((t) => t.id === d.id);
      if (currentIdx >= 0 && list.length > 1) {
        const selfEl = itemRefs.current.get(d.id);
        if (selfEl) {
          const selfRect = selfEl.getBoundingClientRect();
          const selfMid = axis === "x" ? selfRect.left + selfRect.width / 2 : selfRect.top + selfRect.height / 2;

          // Check next neighbor
          if (delta > 0 && currentIdx < list.length - 1) {
            const nextEl = itemRefs.current.get(list[currentIdx + 1].id);
            if (nextEl) {
              const r = nextEl.getBoundingClientRect();
              const mid = axis === "x" ? r.left + r.width / 2 : r.top + r.height / 2;
              if (selfMid > mid) {
                const shift = axis === "x" ? r.width + 6 : r.height + 4;
                d.anchor += shift;
                swapOrder(currentIdx, currentIdx + 1);
                setDragOffset(coord - d.anchor);
                return;
              }
            }
          }
          // Check previous neighbor
          if (delta < 0 && currentIdx > 0) {
            const prevEl = itemRefs.current.get(list[currentIdx - 1].id);
            if (prevEl) {
              const r = prevEl.getBoundingClientRect();
              const mid = axis === "x" ? r.left + r.width / 2 : r.top + r.height / 2;
              if (selfMid < mid) {
                const shift = axis === "x" ? r.width + 6 : r.height + 4;
                d.anchor -= shift;
                swapOrder(currentIdx, currentIdx - 1);
                setDragOffset(coord - d.anchor);
                return;
              }
            }
          }
        }
      }
      setDragOffset(delta);
    },
    onPointerUp: (e: React.PointerEvent<HTMLElement>) => {
      const d = dragRef.current;
      if (!d || d.pointerId !== e.pointerId || d.id !== item.id) return;
      const wasLongPress = d.longPressed;
      const wasMoved = d.moved;
      const wasScrolled = d.scrolled;
      cleanup();

      if (wasLongPress) {
        if (!wasMoved) onLongPress(item);
        return;
      }
      if (wasScrolled) return;

      const now = Date.now();
      const prev = lastTapRef.current;
      if (prev && prev.id === item.id && now - prev.at < DOUBLE_TAP_MS) {
        lastTapRef.current = null;
        haptics.selection();
        onDoubleTap(item);
        return;
      }
      lastTapRef.current = { id: item.id, at: now };
      onSelect(item.id);
    },
    onPointerCancel: () => cleanup(),
  });

  const getDragStyle = (id: string): React.CSSProperties | undefined => {
    if (draggingId !== id) return undefined;
    const transform =
      axis === "x"
        ? `translate3d(${dragOffset}px, 0, 0) scale(1.04)`
        : `translate3d(0, ${dragOffset}px, 0) scale(1.02)`;
    return {
      transform,
      zIndex: 30,
      position: "relative",
      touchAction: "none",
    };
  };

  return { draggingId, registerRef, getItemProps, getDragStyle };
}

/**
 * Horizontally scrollable tab strip that softly fades whichever edge overflows
 * so tab pills dissolve cleanly beside the top-bar action icons instead of
 * clipping hard.
 */
export function ScrollableTabStrip({
  watchKey,
  className,
  children,
}: {
  watchKey: string;
  className?: string;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState<"none" | "left" | "right" | "both">("none");

  const updateFade = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const hasLeft = el.scrollLeft > 4;
    const hasRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    const next = hasLeft && hasRight ? "both" : hasLeft ? "left" : hasRight ? "right" : "none";
    setFade((prev) => (prev === next ? prev : next));
  }, []);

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
  }, [watchKey, updateFade]);

  return (
    <div
      ref={ref}
      data-fade={fade}
      onScroll={updateFade}
      className={cn(
        "m-tab-scroll scrollbar-none flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-1.5 pr-2",
        className
      )}
    >
      {children}
    </div>
  );
}

/**
 * Native Liquid Glass tab actions sheet (Rename / Move / Close) + focused Rename sheet.
 */
export function TabManageSheets({
  orderKey,
  items,
  axis,
  menuTab,
  renameTab,
  onCloseMenu,
  onOpenRename,
  onCloseRename,
  onCloseTab,
}: {
  orderKey: string;
  items: TerminalSession[];
  axis: "x" | "y";
  menuTab: TerminalSession | null;
  renameTab: TerminalSession | null;
  onCloseMenu: () => void;
  onOpenRename: (tab: TerminalSession) => void;
  onCloseRename: () => void;
  onCloseTab: (tabId: string) => void;
}) {
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (renameTab) setName(renameTab.title);
  }, [renameTab]);

  const menuIdx = menuTab ? items.findIndex((t) => t.id === menuTab.id) : -1;
  const canMovePrev = menuIdx > 0;
  const canMoveNext = menuIdx >= 0 && menuIdx < items.length - 1;

  const moveBy = (delta: -1 | 1) => {
    if (!menuTab || menuIdx < 0) return;
    const targetIdx = menuIdx + delta;
    if (targetIdx < 0 || targetIdx >= items.length) return;
    const ordered = items.map((t) => t.id);
    const [moved] = ordered.splice(menuIdx, 1);
    ordered.splice(targetIdx, 0, moved);
    useUiStore.getState().setTabOrder(orderKey, ordered);
    haptics.selection();
  };

  const useNative = useNativeSheets();
  const rows: SheetRow[] = menuTab
    ? [
        {
          id: "header",
          kind: "header",
          label: menuTab.title,
          detail: items.length > 1 ? "Hold & drag a tab to reorder" : menuTab.cwd.split("/").slice(-2).join("/"),
          sfSymbol: menuTab.type === "assistant" ? "sparkles" : "apple.terminal",
        },
        { id: "rename", label: "Rename Tab", sfSymbol: "pencil" },
        ...(canMovePrev
          ? [
              {
                id: "move-prev",
                label: axis === "x" ? "Move Left" : "Move Up",
                sfSymbol: axis === "x" ? "arrow.left" : "arrow.up",
              },
            ]
          : []),
        ...(canMoveNext
          ? [
              {
                id: "move-next",
                label: axis === "x" ? "Move Right" : "Move Down",
                sfSymbol: axis === "x" ? "arrow.right" : "arrow.down",
              },
            ]
          : []),
        { id: "close", label: "Close Tab", sfSymbol: "xmark.circle", destructive: true },
      ]
    : [];

  useNativeSheet(
    `tab-menu-${orderKey}`,
    !!menuTab && useNative,
    rows,
    {
      onClose: onCloseMenu,
      onRow: (rowId) => {
        const target = menuTab;
        onCloseMenu();
        if (!target) return;
        if (rowId === "rename") onOpenRename(target);
        else if (rowId === "move-prev") moveBy(-1);
        else if (rowId === "move-next") moveBy(1);
        else if (rowId === "close") onCloseTab(target.id);
      },
    },
    primaryHex()
  );

  // Fallback alert menu when native sheets aren't available.
  useEffect(() => {
    if (!menuTab || useNative) return;
    const target = menuTab;
    onCloseMenu();
    showAlert(target.title, undefined, [
      { text: "Rename Tab", onPress: () => onOpenRename(target) },
      ...(canMovePrev ? [{ text: axis === "x" ? "Move Left" : "Move Up", onPress: () => moveBy(-1) }] : []),
      ...(canMoveNext ? [{ text: axis === "x" ? "Move Right" : "Move Down", onPress: () => moveBy(1) }] : []),
      { text: "Close Tab", style: "destructive", onPress: () => onCloseTab(target.id) },
      { text: "Cancel", style: "cancel" },
    ]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuTab, useNative]);

  const submitRename = async () => {
    if (!renameTab || !name.trim() || saving) return;
    setSaving(true);
    try {
      await useTerminalStore.getState().renameTerminal(renameTab.id, name.trim());
      haptics.notify("success");
      onCloseRename();
    } catch (err) {
      showAlert("Could not rename tab", String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Sheet
      open={!!renameTab}
      onClose={onCloseRename}
      title="Rename Tab"
      dismissable={!saving}
      icon={<Pencil className="size-5 text-primary" />}
    >
      <form
        className="space-y-4 pt-2"
        onSubmit={(e) => {
          e.preventDefault();
          submitRename();
        }}
      >
        <TextInput
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Tab name"
          aria-label="Tab name"
          autoCapitalize="sentences"
          enterKeyHint="done"
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
        />
        <div className="flex gap-3">
          <MButton type="button" variant="outline" className="flex-1" onClick={onCloseRename} disabled={saving}>
            Cancel
          </MButton>
          <MButton type="submit" className="flex-1" loading={saving} disabled={!name.trim()}>
            Save
          </MButton>
        </div>
      </form>
    </Sheet>
  );
}
