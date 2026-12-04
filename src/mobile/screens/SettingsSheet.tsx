import { useEffect, useState } from "react";
import { Check, Moon, Sparkles, Sun, SunMoon, Wifi, WifiOff, X } from "lucide-react";
import { getVersion } from "@tauri-apps/api/app";
import { cn } from "@/lib/utils";
import { useConnectionStore } from "../stores/connectionStore";
import { useThemeStore, type ThemeOption } from "../stores/themeStore";
import { confirm } from "../stores/uiStore";
import { haptics } from "../lib/platform";
import { Sheet } from "../components/ui";
import { AddDesktop, LinkedDesktops } from "./ConnectSheet";

const THEMES: { id: ThemeOption; name: string; hint?: string; icon: typeof Sun }[] = [
  { id: "system", name: "Automatic", hint: "Light or dark, with your phone", icon: SunMoon },
  { id: "tokyo", name: "Orca Indigo", icon: Sparkles },
  { id: "dark", name: "Orca Purple", icon: Moon },
  { id: "light", name: "Light", icon: Sun },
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

export default function SettingsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const status = useConnectionStore((s) => s.status);
  const error = useConnectionStore((s) => s.error);
  const desktopName = useConnectionStore((s) => s.desktopDeviceName);
  const hasPortals = useConnectionStore((s) => s.linkedPortals.length > 0);
  const { theme, setTheme, syncWithDesktop, setSyncWithDesktop } = useThemeStore();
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
            {connected ? <Wifi className="size-5 shrink-0 text-primary" /> : <WifiOff className="size-5 shrink-0 text-muted-foreground" />}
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

      <Section title="Appearance" description="Customize the look and feel of the app.">
        <div className="mb-5 space-y-3">
          {THEMES.map(({ id, name, hint, icon: Icon }) => {
            const active = theme === id;
            return (
              <button
                key={id}
                onClick={() => {
                  // Picking a theme here is a choice to stop following the desktop's;
                  // otherwise the next status update would quietly undo it.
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
                  <Icon className={cn("size-5", active ? "text-foreground" : "text-muted-foreground")} />
                  <span className="ml-3 text-left">
                    <span className={cn("block font-medium", active ? "text-foreground" : "text-muted-foreground")}>{name}</span>
                    {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
                  </span>
                </span>
                {active && <Check className="size-5 text-foreground" />}
              </button>
            );
          })}
          {theme === "custom" && (
            <div className="flex items-center justify-between rounded-xl border border-primary bg-primary/5 p-4">
              <span className="font-medium text-foreground">Custom (from desktop)</span>
              <Check className="size-5 text-foreground" />
            </div>
          )}
        </div>
        <div className="flex items-center justify-between rounded-xl border border-border bg-card p-4">
          <div className="mr-4 min-w-0 flex-1">
            <div className="font-medium text-foreground">Sync with Desktop</div>
            <div className="mt-0.5 text-xs text-muted-foreground">Use the theme set in Orca on your computer</div>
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
            ["App", "Orca"],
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
          Orca brings git, a terminal, and AI coding into one place. Visually track what your agent changes in
          real-time and commit often with confidence.
        </p>
      </Section>
    </Sheet>
  );
}
