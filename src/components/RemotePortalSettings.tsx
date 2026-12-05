import { useState, useEffect, useMemo } from "react";
import QRCode from "qrcode";
import {
  Smartphone,
  Wifi,
  WifiOff,
  RefreshCw,
  Trash2,
  Copy,
  Check,
  Settings2,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { usePortalStore } from "@/stores/portalStore";
import { cn } from "@/lib/utils";
import type { LinkedDevice } from "@/types";

// QR code rendered locally — the payload contains the pairing passphrase,
// which must never leave the machine (an external QR API would see it).
function QRCodeDisplay({ data, size = 200 }: { data: string; size?: number }) {
  const [qrUrl, setQrUrl] = useState<string>("");

  useEffect(() => {
    QRCode.toDataURL(data, {
      width: size,
      margin: 1,
      color: { dark: "#1a1a1a", light: "#ffffff" },
    })
      .then(setQrUrl)
      .catch((err) => console.error("Failed to generate QR code:", err));
  }, [data, size]);

  return (
    <div className="flex items-center justify-center p-4 bg-white rounded-lg">
      {qrUrl ? (
        <img
          src={qrUrl}
          alt="Pairing QR Code"
          width={size}
          height={size}
          className="rounded"
        />
      ) : (
        <div style={{ width: size, height: size }} />
      )}
    </div>
  );
}

function formatTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const diff = now.getTime() - date.getTime();

  if (diff < 60000) return "just now";
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return date.toLocaleDateString();
}

export function RemotePortalSettings() {
  const {
    isEnabled,
    isListening,
    connectedClients,
    connectedDeviceIds,
    port,
    tailscaleIp,
    tailscaleName,
    error,
    deviceName,
    pairingPassphrase,
    linkedDevices: linkedDevicesRaw,
    enable,
    disable,
    setPort,
    regeneratePairingCode,
    removeDevice,
    setDeviceName,
    syncFromBackend,
  } = usePortalStore();

  // Backend events can momentarily deliver no device list; never let that crash the app
  const linkedDevices = linkedDevicesRaw ?? [];
  const [localPort, setLocalPort] = useState(String(port));
  const [localDeviceName, setLocalDeviceName] = useState(deviceName);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setLocalPort(String(port));
  }, [port]);

  useEffect(() => {
    setLocalDeviceName(deviceName);
  }, [deviceName]);

  // Tailscale may have come up (or gone down) since the app started.
  useEffect(() => {
    syncFromBackend();
  }, [syncFromBackend]);

  const address = tailscaleIp ? `${tailscaleIp}${port === 47821 ? "" : `:${port}`}` : "";

  // The phone connects to the tailnet IP: it never changes and needs no DNS.
  const qrData = useMemo(() => {
    return JSON.stringify({
      type: "orca-portal",
      version: 2,
      host: tailscaleIp,
      port,
      passphrase: pairingPassphrase,
      desktopName: deviceName,
    });
  }, [tailscaleIp, port, pairingPassphrase, deviceName]);

  const handleCopyPassphrase = () => {
    navigator.clipboard.writeText(pairingPassphrase);
    setCopied(true);
    toast.success("Passphrase copied to clipboard");
    setTimeout(() => setCopied(false), 2000);
  };

  const portNumber = Number(localPort);
  const portValid = Number.isInteger(portNumber) && portNumber >= 1024 && portNumber <= 65535;

  const handleSavePort = () => {
    setPort(portNumber);
    toast.success("Port updated");
  };

  const handleCopyAddress = () => {
    navigator.clipboard.writeText(address);
    toast.success("Address copied to clipboard");
  };

  const handleSaveDeviceName = () => {
    setDeviceName(localDeviceName);
    toast.success("Device name updated");
  };

  const handleTogglePortal = (enabled: boolean) => {
    if (enabled) {
      enable();
      toast.success("Remote Portal enabled");
    } else {
      disable();
      toast.success("Remote Portal disabled");
    }
  };

  const handleRemoveDevice = (device: LinkedDevice) => {
    removeDevice(device.id);
    toast.success(`Removed ${device.name}`);
  };

  return (
    <div className="space-y-8">
      {/* Enable/Disable Section */}
      <section>
        <div className="flex items-center justify-between mb-4">
          <div>
            <h2 className="text-lg font-semibold flex items-center gap-2">
              <Smartphone className="h-5 w-5" />
              Remote Portal
            </h2>
            <p className="text-sm text-muted-foreground">
              Control Tailtop from your mobile device
            </p>
          </div>
          <Switch checked={isEnabled} onCheckedChange={handleTogglePortal} />
        </div>

        {/* Connection Status */}
        {isEnabled && (
          <div
            className={cn(
              "flex items-center gap-2 px-3 py-2 rounded-lg text-sm",
              isListening && tailscaleIp
                ? "bg-green-500/10 text-green-500"
                : "bg-yellow-500/10 text-yellow-500"
            )}
          >
            {isListening && tailscaleIp ? (
              <>
                <Wifi className="h-4 w-4" />
                {connectedClients > 0
                  ? `${connectedClients} ${connectedClients === 1 ? "device" : "devices"} connected`
                  : `Ready on ${tailscaleName || tailscaleIp}`}
              </>
            ) : isListening ? (
              <>
                <WifiOff className="h-4 w-4" />
                Tailscale is not connected on this computer
              </>
            ) : (
              <>
                <WifiOff className="h-4 w-4" />
                Starting...
              </>
            )}
          </div>
        )}

        {error && (
          <div className="mt-2 text-sm text-destructive">{error}</div>
        )}
      </section>

      {!isEnabled && (
        <div className="py-10 text-center border border-dashed border-border rounded-lg">
          <Smartphone className="h-8 w-8 mx-auto text-muted-foreground mb-3" />
          <p className="text-sm font-medium">Remote Portal is off</p>
          <p className="text-xs text-muted-foreground mt-1 mb-4">
            Turn it on to get a QR code for pairing your phone. Both devices
            need to be on the same Tailscale network.
          </p>
          <Button onClick={() => handleTogglePortal(true)}>
            Enable Remote Portal
          </Button>
        </div>
      )}

      {isEnabled && (
        <>
          {/* QR Code Section */}
          <section>
            <h3 className="text-sm font-medium mb-3">Pair a Mobile Device</h3>
            {!tailscaleIp ? (
              <div className="py-8 px-6 text-center border border-dashed border-border rounded-lg">
                <WifiOff className="h-8 w-8 mx-auto text-muted-foreground mb-3" />
                <p className="text-sm font-medium">Connect Tailscale to pair</p>
                <p className="text-xs text-muted-foreground mt-1 mb-4">
                  Your phone reaches this computer over your Tailscale network.
                  Sign in to Tailscale here and on your phone, then check again.
                </p>
                <Button variant="outline" size="sm" onClick={() => syncFromBackend()}>
                  <RefreshCw className="h-3 w-3 mr-2" />
                  Check again
                </Button>
              </div>
            ) : (
              <div className="flex gap-6">
                <div className="flex-shrink-0">
                  <QRCodeDisplay data={qrData} size={160} />
                </div>
                <div className="flex-1 space-y-3 min-w-0">
                  <p className="text-sm text-muted-foreground">
                    Open Tailtop on your phone and scan this code. Your phone must
                    be signed in to the same Tailscale network.
                  </p>

                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">
                      Or enter these by hand:
                    </p>
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-muted-foreground w-20 flex-shrink-0">Address</span>
                      <code className="flex-1 min-w-0 truncate px-3 py-1.5 rounded-md bg-muted font-mono text-sm">
                        {address}
                      </code>
                      <Button variant="outline" size="icon" onClick={handleCopyAddress}>
                        <Copy className="h-4 w-4" />
                      </Button>
                    </div>
                    <div className="flex items-start gap-2">
                      <span className="text-xs text-muted-foreground w-20 flex-shrink-0 pt-2">Passphrase</span>
                      {/* Shown in full: it has to be read and typed on the phone. */}
                      <code className="flex-1 min-w-0 break-words px-3 py-1.5 rounded-md bg-muted font-mono text-sm">
                        {pairingPassphrase}
                      </code>
                      <Button variant="outline" size="icon" onClick={handleCopyPassphrase}>
                        {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                      </Button>
                    </div>
                  </div>

                  <button
                    className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                    onClick={regeneratePairingCode}
                  >
                    <RefreshCw className="h-3 w-3" />
                    New passphrase (unlinks every device)
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* Linked Devices Section */}
          <section>
            <h3 className="text-sm font-medium mb-3">
              Linked Devices ({linkedDevices.length})
            </h3>

            {linkedDevices.length === 0 ? (
              <div className="py-8 text-center border border-dashed border-border rounded-lg">
                <Smartphone className="h-8 w-8 mx-auto text-muted-foreground mb-2" />
                <p className="text-sm text-muted-foreground">
                  No devices linked yet
                </p>
                <p className="text-xs text-muted-foreground mt-1">
                  Scan the QR code above with Tailtop on your phone
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {linkedDevices.map((device) => (
                  <div
                    key={device.id}
                    className="flex items-center justify-between px-4 py-3 rounded-lg border border-border"
                  >
                    <div className="flex items-center gap-3">
                      <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10">
                        <Smartphone className="h-5 w-5 text-primary" />
                      </div>
                      <div>
                        <p className="text-sm font-medium">{device.name}</p>
                        {connectedDeviceIds?.includes(device.id) ? (
                          <p className="text-xs text-green-500">Connected now</p>
                        ) : (
                          <p className="text-xs text-muted-foreground">
                            Last seen {formatTimestamp(device.lastSeen)}
                          </p>
                        )}
                      </div>
                    </div>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="text-muted-foreground hover:text-destructive"
                      onClick={() => handleRemoveDevice(device)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Advanced Settings */}
          <section>
            <button
              className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
              onClick={() => setShowAdvanced(!showAdvanced)}
            >
              <Settings2 className="h-4 w-4" />
              Advanced Settings
            </button>

            {showAdvanced && (
              <div className="mt-4 space-y-4 pl-6 border-l-2 border-border">
                {/* Device Name */}
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium">Device Name</p>
                    <p className="text-xs text-muted-foreground">
                      How this desktop appears on mobile devices
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      value={localDeviceName}
                      onChange={(e) => setLocalDeviceName(e.target.value)}
                      className="w-40 h-8 text-sm"
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleSaveDeviceName}
                      disabled={localDeviceName === deviceName}
                    >
                      Save
                    </Button>
                  </div>
                </div>

                {/* Port */}
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium">Port</p>
                    <p className="text-xs text-muted-foreground">
                      Where phones connect. Only your Tailscale network can reach it.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      value={localPort}
                      onChange={(e) => setLocalPort(e.target.value.replace(/\D/g, ""))}
                      className="w-24 h-8 text-sm font-mono"
                      inputMode="numeric"
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleSavePort}
                      disabled={!portValid || portNumber === port}
                    >
                      Save
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
