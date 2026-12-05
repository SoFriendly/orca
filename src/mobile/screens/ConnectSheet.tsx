import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Camera, Check, ChevronRight, Monitor, QrCode, Trash2, X } from "lucide-react";
import { cancel, checkPermissions, Format, requestPermissions, scan } from "@tauri-apps/plugin-barcode-scanner";
import { cn } from "@/lib/utils";
import {
  parseAddress,
  useConnectionStore,
  type LinkedPortal,
} from "../stores/connectionStore";
import { confirm, showAlert } from "../stores/uiStore";
import { haptics, relativeTime } from "../lib/platform";
import { Badge, Field, MButton, Sheet, TextInput } from "../components/ui";

const errorText = (err: unknown, fallback: string) =>
  err instanceof Error ? err.message : typeof err === "string" ? err : fallback;

/**
 * Scan the pairing QR code. The camera shows through the webview, so the page
 * goes transparent while this is up and draws only the frame and a close button.
 */
function Scanner({ onResult, onClose }: { onResult: (data: string) => void; onClose: () => void }) {
  useEffect(() => {
    let live = true;
    document.documentElement.classList.add("scanning");
    scan({ windowed: true, formats: [Format.QRCode] })
      .then((result) => live && onResult(result.content))
      .catch((err) => {
        if (!live) return;
        onClose();
        showAlert("Camera unavailable", `${errorText(err, "The camera could not be started.")}\n\nYou can enter the address and passphrase by hand instead.`);
      });
    return () => {
      live = false;
      document.documentElement.classList.remove("scanning");
      cancel().catch(() => {});
    };
    // Run once per scanner; the callbacks are stable enough for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return createPortal(
    <div className="scanner-overlay fixed inset-0 z-[70] flex flex-col items-center justify-center">
      <div className="size-64 rounded-2xl border-2 border-white shadow-[0_0_0_100vmax_rgba(0,0,0,0.5)]" />
      <p className="relative mt-8 px-8 text-center text-white">
        Point your camera at the QR code in Tailtop's Remote Portal settings on your computer
      </p>
      <button
        onClick={onClose}
        aria-label="Close scanner"
        className="m-pressable absolute left-4 flex size-11 items-center justify-center rounded-full bg-black/50 text-white"
        style={{ top: "calc(env(safe-area-inset-top) + 1rem)" }}
      >
        <X className="size-6" />
      </button>
    </div>,
    document.body
  );
}

/** Start the scanner if the camera may be used. Resolves false when it may not. */
async function cameraAllowed(): Promise<boolean> {
  try {
    let state = await checkPermissions();
    if (state !== "granted") state = await requestPermissions();
    return state === "granted";
  } catch {
    // No camera at all (a simulator): let scan() report it.
    return true;
  }
}

/** Scan-or-type pairing, shared by the Connect sheet and Settings. */
export function AddDesktop({ onPaired }: { onPaired?: () => void }) {
  const pairing = useConnectionStore((s) => s.status === "pairing");
  const [scanning, setScanning] = useState(false);
  const [manual, setManual] = useState(false);
  const [address, setAddress] = useState("");
  const [passphrase, setPassphrase] = useState("");

  const finish = (promise: Promise<void>) =>
    promise.then(
      () => {
        haptics.notify("success");
        setAddress("");
        setPassphrase("");
        setManual(false);
        onPaired?.();
      },
      (err) => {
        haptics.notify("error");
        showAlert("Connection Failed", errorText(err, "Failed to connect"));
      }
    );

  const startScan = async () => {
    if (await cameraAllowed()) return setScanning(true);
    showAlert("Permission Required", "Camera access is needed to scan QR codes. You can also enter the address and passphrase by hand.");
  };

  const pairManually = () => {
    const target = parseAddress(address);
    if (!target) return showAlert("Check the address", "Enter the desktop's Tailscale address, like 100.101.102.103 or my-mac.tailnet.ts.net.");
    finish(useConnectionStore.getState().pair({ ...target, passphrase: passphrase.trim() }));
  };

  return (
    <div className="space-y-3">
      <MButton className="w-full" onClick={startScan} loading={pairing && !manual} icon={<Camera className="size-[18px]" />}>
        Scan QR Code
      </MButton>
      {!manual ? (
        <MButton variant="outline" className="w-full" onClick={() => setManual(true)}>
          Enter Address Instead
        </MButton>
      ) : (
        <form
          className="space-y-3 rounded-xl border border-border p-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (address.trim() && passphrase.trim() && !pairing) pairManually();
          }}
        >
          <Field label="Desktop address" hint="The Tailscale address shown in Tailtop's Remote Portal settings">
            <TextInput placeholder="100.101.102.103" value={address} onChange={(e) => setAddress(e.target.value)} inputMode="url" />
          </Field>
          <Field label="Passphrase">
            <TextInput placeholder="apple-banana-cherry-..." value={passphrase} onChange={(e) => setPassphrase(e.target.value)} enterKeyHint="go" />
          </Field>
          <div className="flex gap-3">
            <MButton type="button" variant="outline" className="flex-1" onClick={() => setManual(false)} disabled={pairing}>
              Cancel
            </MButton>
            <MButton type="submit" className="flex-1" loading={pairing} disabled={!address.trim() || !passphrase.trim()}>
              {pairing ? "Pairing..." : "Pair"}
            </MButton>
          </div>
        </form>
      )}
      {scanning && (
        <Scanner
          onClose={() => setScanning(false)}
          onResult={(data) => {
            setScanning(false);
            finish(useConnectionStore.getState().pairFromQR(data));
          }}
        />
      )}
    </div>
  );
}

/** The paired desktops: tap to switch, bin to forget. */
export function LinkedDesktops({ onSwitched }: { onSwitched?: () => void }) {
  const portals = useConnectionStore((s) => s.linkedPortals);
  const activeId = useConnectionStore((s) => s.activePortalId);
  const connected = useConnectionStore((s) => s.status === "connected");

  const select = async (portal: LinkedPortal) => {
    if (portal.id === activeId && connected) return;
    try {
      await useConnectionStore.getState().selectPortal(portal.id);
      haptics.notify("success");
      onSwitched?.();
    } catch (err) {
      showAlert("Connection Failed", errorText(err, "Failed to connect"));
    }
  };

  const remove = async (portal: LinkedPortal) => {
    if (await confirm("Remove Desktop", `Are you sure you want to remove "${portal.name}"?`, "Remove", true)) {
      useConnectionStore.getState().removePortal(portal.id);
      haptics.notify("warning");
    }
  };

  if (portals.length === 0) {
    return (
      <div className="flex flex-col items-center py-8 text-center">
        <Monitor className="size-8 text-muted-foreground/50" />
        <p className="mt-4 text-muted-foreground">No desktops linked yet</p>
        <p className="mt-1 text-sm text-muted-foreground">Scan a QR code from Tailtop on your computer to get started</p>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {portals.map((portal) => {
        const active = portal.id === activeId && connected;
        return (
          <div
            key={portal.id}
            className={cn(
              "flex items-center rounded-xl border",
              portal.id === activeId ? "border-primary bg-primary/5" : "border-border bg-card"
            )}
          >
            <button className="m-pressable flex min-w-0 flex-1 items-center p-4 text-left" onClick={() => select(portal)}>
              <div className={cn("flex size-10 shrink-0 items-center justify-center rounded-lg", portal.isOnline ? "bg-success-soft text-success" : "bg-muted text-muted-foreground")}>
                <Monitor className="size-5" />
              </div>
              <div className="ml-3 min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate font-medium text-foreground">{portal.name}</span>
                  {active && <Badge tone="success">Active</Badge>}
                </div>
                <div className="truncate text-xs text-muted-foreground">
                  {portal.isOnline ? "Online" : "Offline"} • {portal.host} • Last seen {relativeTime(portal.lastSeen)}
                </div>
              </div>
              {!active && <ChevronRight className="size-[18px] shrink-0 text-muted-foreground" />}
            </button>
            <button className="m-pressable flex size-11 shrink-0 items-center justify-center text-destructive" aria-label={`Remove ${portal.name}`} onClick={() => remove(portal)}>
              <Trash2 className="size-[18px]" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function Card({ title, icon, description, children }: { title: string; icon?: React.ReactNode; description?: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl bg-card p-4 shadow-sm ring-1 ring-border/70">
      <div className="flex items-center gap-2">
        {icon}
        <h3 className="font-semibold text-foreground">{title}</h3>
      </div>
      {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}

export default function ConnectSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const status = useConnectionStore((s) => s.status);
  const error = useConnectionStore((s) => s.error);
  const desktopName = useConnectionStore((s) => s.desktopDeviceName);
  const count = useConnectionStore((s) => s.linkedPortals.length);
  const connected = status === "connected";

  const disconnect = async () => {
    if (await confirm("Disconnect", "Are you sure you want to disconnect?", "Disconnect", true)) {
      useConnectionStore.getState().disconnect();
      haptics.notify("warning");
    }
  };

  return (
    <Sheet open={open} onClose={onClose} title="Connect" full>
      <div className="space-y-4 pt-2">
        <Card title="Connection">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              {connected ? (
                <div className="flex items-center gap-2 text-foreground">
                  <Check className="size-4 shrink-0 text-success" />
                  <span className="truncate">Connected to {desktopName || "Desktop"}</span>
                </div>
              ) : (
                <span className="text-muted-foreground">Not connected</span>
              )}
            </div>
            <Badge tone={connected ? "success" : status === "disconnected" ? "destructive" : "warning"}>{status}</Badge>
          </div>
          {error && (
            <div className="selectable mt-2 flex items-start gap-2 text-sm text-destructive">
              <X className="mt-0.5 size-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {connected && (
            <MButton variant="destructive" className="mt-4" onClick={disconnect}>
              Disconnect
            </MButton>
          )}
        </Card>

        {count > 0 && (
          <Card title={`Linked Desktops (${count})`} icon={<Monitor className="size-[18px] text-info" />} description="Tap any desktop to switch immediately">
            <LinkedDesktops onSwitched={onClose} />
          </Card>
        )}

        <Card title="Add Desktop" icon={<QrCode className="size-[18px] text-ai" />} description="Scan the QR code shown in Tailtop's settings on your computer">
          <AddDesktop onPaired={onClose} />
        </Card>

        {count === 0 && (
          <Card title="Linked Desktops (0)" icon={<Monitor className="size-[18px] text-info" />} description="Switch between connected desktop machines">
            <LinkedDesktops onSwitched={onClose} />
          </Card>
        )}

        <Card title="How to Connect">
          <ol className="space-y-3">
            {[
              "Sign in to Tailscale on this phone and on your computer",
              "Open Tailtop on your computer",
              "Go to Settings → Remote Portal and turn it on",
              'Tap "Scan QR Code" above and scan the code it shows',
            ].map((step, i) => (
              <li key={i} className="flex text-foreground">
                <span className="mr-2 font-bold text-primary">{i + 1}.</span>
                <span className="flex-1">{step}</span>
              </li>
            ))}
          </ol>
        </Card>
      </div>
    </Sheet>
  );
}
