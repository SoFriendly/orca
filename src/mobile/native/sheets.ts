// Sheets drawn by UIKit (real detents, grabber, drag to dismiss, Liquid Glass on
// iOS 26), through tauri-plugin-system-components. The app describes the rows;
// taps and field changes come back as events.
import { useEffect, useRef } from "react";
import {
  dismissSheet,
  onSheetDismissed,
  onSheetField,
  onSheetRow,
  presentSheet,
  type SheetRow,
} from "./systemComponents";
import { useNativeChrome } from "./chrome";

export type { SheetRow };

interface Handlers {
  /** An action row was tapped. */
  onRow?: (rowId: string) => void;
  /** A toggle, select or text field changed. Toggles report "true" / "false". */
  onField?: (rowId: string, value: string) => void;
  /** The sheet went away, by the user's hand or not. */
  onClose: () => void;
}

const open = new Map<string, Handlers>();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  onSheetRow((e) => open.get(e.sheetId)?.onRow?.(e.rowId)).catch(() => {});
  onSheetField((e) => open.get(e.sheetId)?.onField?.(e.rowId, e.value)).catch(() => {});
  onSheetDismissed((e) => {
    const handlers = open.get(e.sheetId);
    open.delete(e.sheetId);
    handlers?.onClose();
  }).catch(() => {});
}

/** Whether sheets can be native here. The same condition as the native tab bar. */
export const useNativeSheets = useNativeChrome;

/**
 * Show a native sheet while `isOpen`, keeping its rows current: presenting a
 * sheet that is already up updates it in place. Does nothing where sheets
 * aren't native; render the HTML sheet instead.
 */
export function useNativeSheet(id: string, isOpen: boolean, rows: SheetRow[], handlers: Handlers, tint?: string) {
  const latest = useRef(handlers);
  latest.current = handlers;
  const rowsKey = JSON.stringify(rows);
  const native = useNativeChrome();
  const active = isOpen && native;

  useEffect(() => {
    if (!active) return;
    listen();
    open.set(id, {
      onRow: (rowId) => latest.current.onRow?.(rowId),
      onField: (rowId, value) => latest.current.onField?.(rowId, value),
      onClose: () => latest.current.onClose(),
    });
    presentSheet({ id, rows: JSON.parse(rowsKey), ...(tint ? { tint } : {}) }).catch((err) => {
      console.warn("[sheets] could not present", id, err);
      open.delete(id);
      latest.current.onClose();
    });
  }, [active, id, rowsKey, tint]);

  // Closed from our side (a row acted, the screen went away): take the sheet down.
  useEffect(() => {
    if (!active) return;
    return () => {
      if (open.delete(id)) dismissSheet(id).catch(() => {});
    };
  }, [active, id]);
}
