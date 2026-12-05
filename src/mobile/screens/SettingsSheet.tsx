import { useEffect, useState } from "react";
import { Bot, Check, GitBranch, Monitor, MonitorOff, Moon, Sparkles, Sun, SunMoon, Terminal, X } from "lucide-react";
import { getVersion } from "@tauri-apps/api/app";
import { cn } from "@/lib/utils";
import { useConnectionStore } from "../stores/connectionStore";
import { useThemeStore, type ThemeOption } from "../stores/themeStore";
import { confirm, showAlert, useUiStore, type DefaultProjectTab } from "../stores/uiStore";
import { primaryHex } from "../native/chrome";
import { useNativeSheets, useNativeSheet, type SheetRow } from "../native/sheets";
import { haptics } from "../lib/platform";
import { Sheet } from "../components/ui";
import { AddDesktop, LinkedDesktops } from "./ConnectSheet";

const THEMES: { id: ThemeOption; name: string; hint?: string; icon: typeof Sun }[] = [
  { id: "system", name: "Automatic", hint: "Light or dark, with your phone", icon: SunMoon },
  { id: "tokyo", name: "Tailtop Indigo", icon: Sparkles },
  { id: "dark", name: "Tailtop Purple", icon: Moon },
  { id: "light", name: "Light", icon: Sun },
];

const THEME_SYMBOLS: Partial<Record<ThemeOption, string>> = {
  system: "circle.lefthalf.filled",
  tokyo: "sparkles",
  dark: "moon.fill",
  light: "sun.max.fill",
};

const DEFAULT_TABS: { id: DefaultProjectTab; name: string; hint: string; sfSymbol: string; icon: typeof Sparkles }[] = [
  {
    id: "last",
    name: "Smart (Last Used)",
    hint: "Resume each project's last tab or jump to a running session",
    sfSymbol: "wand.and.stars",
    icon: Sparkles,
  },
  { id: "git", name: "Git", hint: "Open to changed files and history", sfSymbol: "arrow.trianglehead.branch", icon: GitBranch },
  { id: "assistant", name: "Apps", hint: "Open to assistants and Mac windows", sfSymbol: "sparkles", icon: Bot },
  { id: "terminal", name: "Terminal", hint: "Open to shell terminals", sfSymbol: "apple.terminal", icon: Terminal },
];

function Section({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return (
    <section className="border-b border-border py-6 last:border-b-0">
      <h3 className="text-lg font-semibold text-foreground">{title}</h3>
      <p className="mb-5 mt-1 text-sm text-muted-foreground">{description}</p>
      {children}
    </section>
  );
}

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (value: boolean) => void; label: string }) {
  return (
    <button
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cn("relative h-[31px] w-[51px] shrink-0 rounded-full transition-colors", checked ? "bg-primary" : "bg-muted")}
    >
      <span className={cn("absolute left-0.5 top-0.5 size-[27px] rounded-full bg-white shadow transition-transform", checked && "translate-x-5")} />
    </button>
  );
}

/**
 * Settings as a system sheet. Everything in it is a tap, a switch or a menu, so
 * UIKit can draw all of it; adding and removing desktops needs typing and lives
 * in the Connect sheet, one row away.
 */
function NativeSettings({ open, onClose }: { open: boolean; onClose: () => void }) {
  const status = useConnectionStore((s) => s.status);
  const error = useConnectionStore((s) => s.error);
  const desktopName = useConnectionStore((s) => s.desktopDeviceName);
  const portals = useConnectionStore((s) => s.linkedPortals);
  const activeId = useConnectionStore((s) => s.activePortalId);
  const theme = useThemeStore((s) => s.theme);
  const syncWithDesktop = useThemeStore((s) => s.syncWithDesktop);
  const defaultProjectTab = useUiStore((s) => s.defaultProjectTab);
  const setDefaultProjectTab = useUiStore((s) => s.setDefaultProjectTab);
  const [version, setVersion] = useState("");
  const connected = status === "connected";

  useEffect(() => {
    getVersion().then(setVersion, () => {});
  }, []);

  const [subSheet, setSubSheet] = useState<"theme" | "defaultTab" | null>(null);
  useEffect(() => {
    if (!open) setSubSheet(null);
  }, [open]);

  const choices = [
    ...THEMES.map((t) => ({ id: t.id, name: t.name, hint: t.hint, symbol: THEME_SYMBOLS[t.id] ?? "paintbrush" })),
    ...(theme === "custom"
      ? [{ id: "custom" as ThemeOption, name: "Custom (from desktop)", hint: undefined, symbol: "paintpalette" }]
      : []),
  ];
  const themeName = choices.find((c) => c.id === theme)?.name ?? "Automatic";
  const defaultTabName = DEFAULT_TABS.find((t) => t.id === defaultProjectTab)?.name ?? "Smart (Last Used)";
  const tint = primaryHex();

  useNativeSheet(
    "theme",
    open && subSheet === "theme",
    [
      { id: "header", kind: "header", label: "Theme", sfSymbol: "paintbrush.fill" },
      ...choices.map((c) => ({
        id: c.id,
        label: c.name,
        ...(c.hint ? { detail: c.hint } : {}),
        sfSymbol: c.id === theme ? "checkmark.circle.fill" : c.symbol,
      })),
    ],
    {
      onClose: () => setSubSheet(null),
      onRow: (rowId) => {
        const themes = useThemeStore.getState();
        themes.setSyncWithDesktop(false);
        themes.setTheme(rowId as ThemeOption);
        haptics.selection();
        setSubSheet(null);
      },
    },
    tint
  );

  useNativeSheet(
    "default-tab",
    open && subSheet === "defaultTab",
    [
      { id: "header", kind: "header", label: "Default Project Tab", detail: "When opening a project", sfSymbol: "rectangle.grid.1x2.fill" },
      ...DEFAULT_TABS.map((item) => ({
        id: item.id,
        label: item.name,
        detail: item.hint,
        sfSymbol: item.id === defaultProjectTab ? "checkmark.circle.fill" : item.sfSymbol,
      })),
    ],
    {
      onClose: () => setSubSheet(null),
      onRow: (rowId) => {
        setDefaultProjectTab(rowId as DefaultProjectTab);
        haptics.selection();
        setSubSheet(null);
      },
    },
    tint
  );

  const others = portals.filter((p) => !(p.id === activeId && connected));
  const rows: SheetRow[] = [
    {
      id: "status",
      kind: "header",
      label: connected ? "Connected" : status === "connecting" || status === "pairing" ? "Connecting..." : "Not Connected",
      detail: connected ? desktopName || "Desktop" : error || "No desktop",
      sfSymbol: connected ? "desktopcomputer" : "desktopcomputer.trianglebadge.exclamationmark",
    },
    ...(connected ? [{ id: "disconnect", label: "Disconnect", sfSymbol: "xmark.circle", destructive: true }] : []),
    ...others.map((p) => ({
      id: `portal:${p.id}`,
      label: `Connect to ${p.name}`,
      detail: p.host,
      sfSymbol: "desktopcomputer",
    })),
    {
      id: "desktops",
      label: portals.length ? "Add or Remove Desktops" : "Connect a Desktop",
      sfSymbol: "qrcode.viewfinder",
    },
    {
      id: "defaultTab",
      label: "Default Project Tab",
      detail: defaultTabName,
      sfSymbol: "rectangle.grid.1x2.fill",
    },
    {
      id: "theme",
      label: "Theme",
      detail: themeName,
      sfSymbol: "paintbrush.fill",
    },
    {
      id: "sync",
      kind: "toggle",
      label: "Use Desktop Theme",
      detail: "Match the theme set in Tailtop on your computer",
      sfSymbol: "desktopcomputer",
      on: syncWithDesktop,
    },
    {
      id: "about",
      kind: "text",
      label: `Tailtop ${version}\nThink in changes, not commands.`,
    },
  ];

  useNativeSheet(
    "settings",
    open && subSheet === null,
    rows,
    {
      onClose,
      onRow: (rowId) => {
        if (rowId === "disconnect") {
          useConnectionStore.getState().disconnect();
          haptics.notify("warning");
        } else if (rowId === "desktops") {
          useUiStore.getState().openSheet("connect");
        } else if (rowId === "theme") {
          setSubSheet("theme");
        } else if (rowId === "defaultTab") {
          setSubSheet("defaultTab");
        } else if (rowId.startsWith("portal:")) {
          useConnectionStore.getState().selectPortal(rowId.slice("portal:".length)).then(
            () => haptics.notify("success"),
            (err) => showAlert("Connection Failed", err instanceof Error ? err.message : "Failed to connect")
          );
          onClose();
        }
      },
      onField: (rowId, value) => {
        if (rowId === "sync") {
          useThemeStore.getState().setSyncWithDesktop(value === "true");
          if (value === "true") useConnectionStore.getState().requestStatus();
        }
        haptics.selection();
      },
    },
    tint
  );
  return null;
}

export default function SettingsSheet(props: { open: boolean; onClose: () => void }) {
  return useNativeSheets() ? <NativeSettings {...props} /> : <HtmlSettings {...props} />;
}

function HtmlSettings({ open, onClose }: { open: boolean; onClose: () => void }) {
  const status = useConnectionStore((s) => s.status);
  const error = useConnectionStore((s) => s.error);
  const desktopName = useConnectionStore((s) => s.desktopDeviceName);
  const hasPortals = useConnectionStore((s) => s.linkedPortals.length > 0);
  const { theme, setTheme, syncWithDesktop, setSyncWithDesktop } = useThemeStore();
  const defaultProjectTab = useUiStore((s) => s.defaultProjectTab);
  const setDefaultProjectTab = useUiStore((s) => s.setDefaultProjectTab);
  const [version, setVersion] = useState("");
  const connected = status === "connected";

  useEffect(() => {
    getVersion().then(setVersion, () => {});
  }, []);

  const disconnect = async () => {
    if (await confirm("Disconnect", "Are you sure you want to disconnect?", "Disconnect", true)) {
      useConnectionStore.getState().disconnect();
      haptics.notify("warning");
    }
  };

  return (
    <Sheet open={open} onClose={onClose} title="Settings" full>
      <Section title="Connection" description="Manage your desktop connection.">
        <div className={cn("mb-4 flex items-center justify-between rounded-xl p-4", connected ? "bg-primary/10" : "bg-muted")}>
          <div className="flex min-w-0 items-center">
            {connected ? <Monitor className="size-5 shrink-0 text-primary" /> : <MonitorOff className="size-5 shrink-0 text-muted-foreground" />}
            <div className="ml-3 min-w-0">
              <div className={cn("font-medium", connected ? "text-primary" : "text-muted-foreground")}>
                {connected ? "Connected" : status === "connecting" ? "Connecting..." : "Not Connected"}
              </div>
              {connected && desktopName && <div className="truncate text-xs text-muted-foreground">{desktopName}</div>}
            </div>
          </div>
          {connected && (
            <button onClick={disconnect} className="m-pressable rounded-lg bg-destructive-soft px-3 py-1.5 text-sm font-medium text-destructive">
              Disconnect
            </button>
          )}
        </div>
        {error && (
          <div className="selectable mb-4 flex items-start gap-2 rounded-lg bg-destructive-soft p-3 text-sm text-destructive">
            <X className="mt-0.5 size-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}
        <AddDesktop />
      </Section>

      {hasPortals && (
        <Section title="Linked Desktops" description="Switch between your paired desktop computers.">
          <LinkedDesktops />
        </Section>
      )}

      <Section title="Navigation" description="Choose which tab opens when selecting a project.">
        <div className="space-y-2.5">
          {DEFAULT_TABS.map(({ id, name, hint, icon: Icon }) => {
            const active = defaultProjectTab === id;
            return (
              <button
                key={id}
                onClick={() => {
                  setDefaultProjectTab(id);
                  haptics.selection();
                }}
                className={cn(
                  "m-pressable flex w-full items-center justify-between rounded-xl border p-4",
                  active ? "border-primary bg-primary/5" : "border-border bg-card"
                )}
              >
                <span className="flex items-center text-left">
                  <Icon className={cn("size-5 shrink-0", active ? "text-primary" : "text-muted-foreground")} />
                  <span className="ml-3">
                    <span className={cn("block font-medium", active ? "text-foreground" : "text-muted-foreground")}>{name}</span>
                    <span className="block text-xs text-muted-foreground">{hint}</span>
                  </span>
                </span>
                {active && <Check className="size-5 shrink-0 text-primary" />}
              </button>
            );
          })}
        </div>
      </Section>

      <Section title="Appearance" description="Customize the look and feel of the app.">
        <div className="mb-5 space-y-2.5">
          {THEMES.map(({ id, name, hint, icon: Icon }) => {
            const active = theme === id;
            return (
              <button
                key={id}
                onClick={() => {
                  setSyncWithDesktop(false);
                  setTheme(id);
                  haptics.impact("light");
                }}
                className={cn(
                  "m-pressable flex w-full items-center justify-between rounded-xl border p-4",
                  active ? "border-primary bg-primary/5" : "border-border bg-card"
                )}
              >
                <span className="flex items-center">
                  <Icon className={cn("size-5", active ? "text-primary" : "text-muted-foreground")} />
                  <span className="ml-3 text-left">
                    <span className={cn("block font-medium", active ? "text-foreground" : "text-muted-foreground")}>{name}</span>
                    {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
                  </span>
                </span>
                {active && <Check className="size-5 text-primary" />}
              </button>
            );
          })}
          {theme === "custom" && (
            <div className="flex items-center justify-between rounded-xl border border-primary bg-primary/5 p-4">
              <span className="font-medium text-foreground">Custom (from desktop)</span>
              <Check className="size-5 text-primary" />
            </div>
          )}
        </div>
        <div className="flex items-center justify-between rounded-xl border border-border bg-card p-4">
          <div className="mr-4 min-w-0 flex-1">
            <div className="font-medium text-foreground">Sync with Desktop</div>
            <div className="mt-0.5 text-xs text-muted-foreground">Use the theme set in Tailtop on your computer</div>
          </div>
          <Toggle
            label="Sync with Desktop"
            checked={syncWithDesktop}
            onChange={(value) => {
              setSyncWithDesktop(value);
              haptics.impact("light");
              if (value) useConnectionStore.getState().requestStatus();
            }}
          />
        </div>
      </Section>

      <Section title="About" description="Think in changes, not commands.">
        <dl className="space-y-1 text-sm">
          {[
            ["App", "Tailtop"],
            ["Version", version || "-"],
            ["License", "MIT"],
          ].map(([key, value]) => (
            <div key={key} className="flex justify-between py-2">
              <dt className="text-muted-foreground">{key}</dt>
              <dd className={cn("text-foreground", key === "Version" && "font-mono")}>{value}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-5 rounded-xl bg-muted/50 p-4 text-xs text-muted-foreground">
          Tailtop brings git, a terminal, and AI coding into one place. Visually track what your agent changes in
          real-time and commit often with confidence.
        </p>
      </Section>
    </Sheet>
  );
}
