import { useEffect, useRef, useState } from "react";
import { ChevronRight, Loader2 } from "lucide-react";
import { launchMacApp, showMacWindow, surface, type MacApp } from "../lib/desktopSurface";
import { useConnectionStore } from "../stores/connectionStore";
import { showAlert } from "../stores/uiStore";
import { MacAppIcon } from "./MacAppIcon";
import { SectionLabel } from "./ui";

export function DockApps({ onBrowse, onOpened }: { onBrowse: (windowFilter: string) => void; onOpened: () => void }) {
  const portal = useConnectionStore((s) => s.activePortalId);
  const project = useConnectionStore((s) => s.activeProject?.id);
  const [apps, setApps] = useState<MacApp[]>([]);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [launching, setLaunching] = useState("");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    let live = true;
    setApps([]);
    setError(false);
    surface<MacApp[]>("dock_applications").then(
      (items) => { if (live) setApps(items); },
      () => { if (live) setError(true); }
    );
    return () => { live = false; mounted.current = false; };
  }, [portal, retry]);
  async function launch(app: MacApp) {
    const current = () => mounted.current && useConnectionStore.getState().activePortalId === portal
      && useConnectionStore.getState().activeProject?.id === project;
    setLaunching(app.application_id);
    try {
      const windows = await launchMacApp(app.application_id, current);
      if (!current() || !windows) return;
      if (windows.length === 1) {
        showMacWindow({ ...windows[0], icon: windows[0].icon || app.icon });
        onOpened();
      } else {
        onBrowse(app.application_id);
      }
    } catch (e) {
      if (current()) showAlert("Could not open " + app.name, String(e));
    } finally {
      if (mounted.current) setLaunching("");
    }
  }
  return (
    <section className="mt-5">
      <div className="mb-2 flex items-center justify-between">
        <SectionLabel>Mac Dock</SectionLabel>
        <button className="m-pressable flex min-h-11 items-center gap-1 px-2 text-sm font-medium text-primary"
          onClick={() => onBrowse("")}>All applications <ChevronRight className="size-4" /></button>
      </div>
      {error && <button className="text-sm text-muted-foreground" onClick={() => setRetry(retry + 1)}>Reload Dock apps</button>}
      <div className="grid grid-cols-4 gap-x-2 gap-y-3 sm:grid-cols-6">
        {apps.map((app) => (
          <button key={app.application_id} disabled={!!launching} onClick={() => void launch(app)}
            className="m-pressable flex min-w-0 flex-col items-center gap-1 text-center">
            <span className="flex size-11 items-center justify-center">
              {launching === app.application_id ? <Loader2 className="size-5 animate-spin" />
                : <MacAppIcon icon={app.icon} className="size-full object-contain" />}
            </span>
            <span className="line-clamp-2 text-xs">{app.name}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
