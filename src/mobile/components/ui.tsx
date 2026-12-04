// Building blocks shared by every phone screen.
import { useEffect, type ComponentType, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Loader2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { nativeChrome, useCoversScreen, useNativeButton } from "../native/chrome";
import { useUiStore } from "../stores/uiStore";

type IconType = ComponentType<{ className?: string }>;

/* ---------------------------------------------------------------- buttons */

interface MButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "default" | "outline" | "ghost" | "destructive" | "secondary";
  size?: "default" | "sm" | "lg";
  loading?: boolean;
  icon?: ReactNode;
}

/** A touch-sized button (44pt tall by default). */
export function MButton({
  variant = "default",
  size = "default",
  loading,
  icon,
  className,
  children,
  disabled,
  ...props
}: MButtonProps) {
  return (
    <button
      {...props}
      disabled={disabled || loading}
      className={cn(
        "m-pressable inline-flex items-center justify-center gap-2 rounded-xl font-medium disabled:opacity-50 disabled:pointer-events-none",
        size === "default" && "h-11 px-4 text-[15px]",
        size === "sm" && "h-9 px-3 text-sm",
        size === "lg" && "h-12 px-5 text-base",
        variant === "default" && "bg-primary text-primary-foreground",
        variant === "secondary" && "bg-secondary text-secondary-foreground",
        variant === "outline" && "border border-border bg-transparent text-foreground",
        variant === "ghost" && "text-foreground",
        variant === "destructive" && "bg-destructive text-destructive-foreground",
        className
      )}
    >
      {loading ? <Loader2 className="size-4 animate-spin" /> : icon}
      {children}
    </button>
  );
}

/** A square icon button with a 44pt hit area. */
export function IconButton({
  icon: Icon,
  label,
  className,
  ...props
}: { icon: IconType; label: string } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...props}
      aria-label={label}
      className={cn(
        "m-pressable inline-flex size-11 shrink-0 items-center justify-center rounded-full text-foreground disabled:opacity-40",
        className
      )}
    >
      <Icon className="size-[22px]" />
    </button>
  );
}

/* ---------------------------------------------------------------- top bar */

export interface BarAction {
  id: string;
  label: string;
  /** SF Symbol for the native button. */
  sfSymbol: string;
  /** Icon for the HTML fallback. */
  icon: IconType;
  /** Hex colour, to signal state (connected / not). */
  tint?: string;
  onPress: () => void;
}

function NativeAction({ action, anchor }: { action: BarAction; anchor: "leading" | "trailing" }) {
  useNativeButton(
    action.id,
    { sfSymbol: action.sfSymbol, anchor, label: action.label, tint: action.tint },
    action.onPress
  );
  return null;
}

/**
 * The app's bar buttons, drawn by UIKit (in the navigation bar, or iPhone
 * Duo's rail). Mounted once at the root: several screens stay mounted at the
 * same time, and each native button must have exactly one owner.
 */
export function NativeBarButtons({ leading, trailing }: { leading: BarAction[]; trailing: BarAction[] }) {
  if (!nativeChrome) return null;
  return (
    <>
      {leading.map((a) => <NativeAction key={a.id} action={a} anchor="leading" />)}
      {trailing.map((a) => <NativeAction key={a.id} action={a} anchor="trailing" />)}
    </>
  );
}

/**
 * The bar at the top of a screen. With native chrome the buttons are UIKit's
 * (see NativeBarButtons) and only `children` render here; otherwise it is an
 * ordinary HTML bar.
 */
export function TopBar({
  leading = [],
  trailing = [],
  title,
  children,
}: {
  leading?: BarAction[];
  trailing?: BarAction[];
  title?: string;
  children?: ReactNode;
}) {
  if (nativeChrome) {
    return children ? (
      <div className="m-native-bar flex min-h-11 shrink-0 items-center px-4">{children}</div>
    ) : null;
  }
  return (
    <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-1">
      <div className="flex w-24 items-center">
        {leading.map((a) => (
          <IconButton key={a.id} icon={a.icon} label={a.label} onClick={a.onPress} style={a.tint ? { color: a.tint } : undefined} />
        ))}
      </div>
      <div className="flex min-w-0 flex-1 items-center justify-center">
        {children ?? <span className="truncate text-[17px] font-semibold">{title}</span>}
      </div>
      <div className="flex w-24 items-center justify-end">
        {trailing.map((a) => (
          <IconButton key={a.id} icon={a.icon} label={a.label} onClick={a.onPress} style={a.tint ? { color: a.tint } : undefined} />
        ))}
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------- sheets */

/**
 * A modal that slides up from the bottom. `full` covers the screen (settings,
 * pairing); otherwise it is as tall as its content. On a wide display (an
 * unfolded iPhone Duo) it is a centred card rather than a full-width slab.
 */
export function Sheet({
  open,
  onClose,
  title,
  icon,
  full = false,
  dismissable = true,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  icon?: ReactNode;
  full?: boolean;
  dismissable?: boolean;
  children: ReactNode;
}) {
  useCoversScreen(open);
  if (!open) return null;
  return createPortal(
    <div className="absolute inset-0 z-50 flex flex-col justify-end sm:items-center sm:justify-center">
      <div className="m-sheet-backdrop absolute inset-0 bg-black/50" onClick={dismissable ? onClose : undefined} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cn(
          "m-sheet-panel relative flex w-full flex-col bg-card text-card-foreground shadow-2xl",
          "rounded-t-3xl sm:max-w-xl sm:rounded-3xl",
          full ? "h-full rounded-none sm:h-[min(88%,52rem)]" : "max-h-[92%]"
        )}
        style={{ paddingTop: full ? "env(safe-area-inset-top)" : undefined }}
      >
        <div className="flex shrink-0 items-center justify-between gap-2 py-2 pl-5 pr-2">
          <div className="flex min-w-0 items-center gap-2">
            {icon}
            <h2 className="truncate text-lg font-semibold">{title}</h2>
          </div>
          <IconButton icon={X} label="Close" onClick={onClose} className="text-muted-foreground" disabled={!dismissable} />
        </div>
        <div
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5"
          style={{ paddingBottom: "calc(max(env(safe-area-inset-bottom), 1.25rem) + 0.25rem)" }}
        >
          {children}
        </div>
      </div>
    </div>,
    document.body
  );
}

/* ---------------------------------------------------------------- dialogs */

/** Renders alerts queued with showAlert()/confirm(). Mounted once, at the root. */
export function DialogHost() {
  const dialog = useUiStore((s) => s.dialogs[0]);
  const dismiss = useUiStore((s) => s.dismissDialog);
  useCoversScreen(!!dialog);

  // Don't leave a field focused (and the keyboard up) behind the alert.
  useEffect(() => {
    if (dialog) (document.activeElement as HTMLElement | null)?.blur?.();
  }, [dialog]);

  if (!dialog) return null;
  const stacked = dialog.buttons.length > 2;
  return createPortal(
    <div className="absolute inset-0 z-[60] flex items-center justify-center p-8">
      <div className="m-sheet-backdrop absolute inset-0 bg-black/50" />
      <div role="alertdialog" aria-modal="true" aria-label={dialog.title} className="m-dialog-panel relative w-full max-w-xs overflow-hidden rounded-2xl bg-card text-card-foreground shadow-2xl">
        <div className="px-5 pb-4 pt-5 text-center">
          <h2 className="text-[17px] font-semibold">{dialog.title}</h2>
          {dialog.message && (
            <p className="selectable mt-1.5 max-h-60 overflow-y-auto whitespace-pre-wrap break-words text-[13px] leading-snug text-muted-foreground">
              {dialog.message}
            </p>
          )}
        </div>
        <div className={cn("flex border-t border-border", stacked ? "flex-col divide-y divide-border" : "divide-x divide-border")}>
          {dialog.buttons.map((button, i) => (
            <button
              key={i}
              className={cn(
                "m-pressable h-11 flex-1 text-[16px]",
                button.style === "destructive" ? "text-destructive" : "text-primary",
                button.style !== "cancel" && "font-semibold"
              )}
              onClick={() => {
                dismiss(dialog.id);
                button.onPress?.();
              }}
            >
              {button.text}
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body
  );
}

/* ------------------------------------------------------------------ misc */

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-sm font-medium text-foreground">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

export function TextInput({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
      {...props}
      className={cn(
        "h-12 w-full rounded-xl border border-input bg-background px-4 text-foreground outline-none placeholder:text-muted-foreground focus:border-primary",
        className
      )}
    />
  );
}

export function SectionLabel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("px-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground", className)}>
      {children}
    </div>
  );
}

export function Badge({
  tone = "muted",
  children,
}: {
  tone?: "muted" | "success" | "warning" | "destructive" | "primary";
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
        tone === "muted" && "bg-muted text-muted-foreground",
        tone === "success" && "bg-success-soft text-success",
        tone === "warning" && "bg-warning-soft text-warning",
        tone === "destructive" && "bg-destructive-soft text-destructive",
        tone === "primary" && "bg-primary/20 text-primary"
      )}
    >
      {children}
    </span>
  );
}

/** A centred message for a screen with nothing to show yet. */
export function EmptyState({
  icon: Icon,
  title,
  message,
  children,
}: {
  icon: IconType;
  title: string;
  message?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-8 py-12 text-center">
      <div className="mb-4 flex size-14 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
        <Icon className="size-7" />
      </div>
      <h2 className="text-base font-semibold text-foreground">{title}</h2>
      {message && <p className="mt-1.5 max-w-xs text-sm text-muted-foreground">{message}</p>}
      {children && <div className="mt-5">{children}</div>}
    </div>
  );
}
