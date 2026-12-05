import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ChevronRight,
  Eye,
  FolderPlus,
  LayoutGrid,
  PanelsLeftBottom,
  RefreshCw,
  ArrowUp,
  File,
  Folder,
  MoreHorizontal,
  Search,
} from "lucide-react";
import { MacAppIcon } from "../components/MacAppIcon";
import { IconButton, MButton, SectionLabel, Sheet, TextInput } from "../components/ui";
import {
  surface,
  previewOnMac,
  showMacWindow,
  type MacWindow,
  launchMacApp,
  type MacApp,
} from "../lib/desktopSurface";
import { useConnectionStore } from "../stores/connectionStore";
import { confirm, showAlert } from "../stores/uiStore";

type Entry = {
  name: string;
  is_directory: boolean;
  size: number;
  modified_at_millis: number;
};
type Listing = { path: string; entries: Entry[] };
const sections = { Files: Folder, Apps: LayoutGrid, Windows: PanelsLeftBottom };
type Tab = keyof typeof sections;
const join = (dir: string, name: string) => dir.replace(/\/$/, "") + "/" + name;
const parent = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

export default function DesktopSheet({
  onClose,
  initialTab = "Files",
  initialAppFilter = "",
}: {
  onClose: () => void;
  initialTab?: Tab;
  initialAppFilter?: string;
}) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [path, setPath] = useState("~");
  const [listing, setListing] = useState<Listing | null>(null);
  const [apps, setApps] = useState<MacApp[]>([]);
  const [windows, setWindows] = useState<MacWindow[]>([]);
  const [query, setQuery] = useState("");
  const [hidden, setHidden] = useState(false);
  const [version, refresh] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [actions, setActions] = useState<Entry | null>(null);
  const [edit, setEdit] = useState<"Folder" | "Rename" | "Go to folder" | null>(
    null,
  );
  const [value, setValue] = useState("");
  const [pending, setPending] = useState<{
    op: "copy" | "move";
    path: string;
  } | null>(null);
  const [progress, setProgress] = useState("");
  const active = useRef(true);
  const [appFilter, setAppFilter] = useState(initialAppFilter);
  const portal = useConnectionStore((s) => s.activePortalId);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    let current = true;
    setBusy(true);
    setError("");
    setActions(null);
    const load = async () => {
      if (tab === "Files") {
        setListing(null);
        const v = await surface<Listing>("files", { path });
        if (current) setListing(v);
      }
      if (tab === "Apps") {
        const v = await surface<MacApp[]>("applications");
        if (current) setApps(v);
      }
      if (tab === "Windows") {
        const v = await surface<MacWindow[]>("windows");
        if (current) setWindows(v);
      }
    };
    load()
      .catch((e) => {
        if (current) setError(String(e));
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
    };
  }, [tab, path, version, portal]);
  const switchTab = (next: Tab) => {
    setTab(next);
    setQuery("");
    setActions(null);
    setEdit(null);
    setAppFilter("");
  };
  const changeFile = async (op: string, source: string, destination = "") => {
    try {
      await surface("change_file", { op, path: source, destination });
      setActions(null);
      refresh((n) => n + 1);
      return true;
    } catch (e) {
      setError(String(e));
      return false;
    }
  };
  const startEdit = (kind: typeof edit, initial = "") => {
    setEdit(kind);
    setValue(initial);
  };
  const submit = async () => {
    if (edit === "Go to folder") {
      if (value.trim()) setPath(value.trim());
      setEdit(null);
      return;
    }
    if (
      !listing ||
      !value.trim() ||
      value.includes("/") ||
      value === "." ||
      value === ".."
    )
      return;
    const target = join(listing.path, value);
    if (
      await changeFile(
        edit === "Rename" ? "rename" : "mkdir",
        edit === "Rename" && actions
          ? join(listing.path, actions.name)
          : target,
        target,
      )
    )
      setEdit(null);
  };
  const download = async (entry: Entry) => {
    if (!listing || progress) return;
    const source = join(listing.path, entry.name),
      id = crypto.randomUUID();
    setActions(null);
    setProgress("Downloading " + entry.name);
    let offset = 0;
    try {
      while (
        active.current &&
        useConnectionStore.getState().activePortalId === portal
      ) {
        const f = await surface<{ data: string; total: number; eof: boolean }>(
          "download",
          { path: source, offset },
        );
        if (
          !active.current ||
          useConnectionStore.getState().activePortalId !== portal
        )
          break;
        const saved = await invoke<string | null>("save_mobile_download", {
          id,
          name: entry.name,
          offset,
          data: f.data,
          done: f.eof,
        });
        if (f.eof) {
          showAlert(
            "Saved to Files",
            "On My iPhone → Tailtop → Downloads → " + saved,
          );
          return;
        }
        const size = atob(f.data).length;
        if (!size) throw new Error("The file changed during download.");
        offset += size;
        setProgress(
          "Downloading " +
            entry.name +
            " · " +
            Math.round((offset / f.total) * 100) +
            "%",
        );
      }
    } catch (e) {
      if (active.current) setError(String(e));
    } finally {
      await invoke("save_mobile_download", {
        id,
        name: entry.name,
        offset,
        data: null,
        done: false,
      }).catch(() => {});
      if (active.current) setProgress("");
    }
  };
  const launch = async (app: MacApp) => {
    const current = () => active.current && useConnectionStore.getState().activePortalId === portal;
    try {
      const owned = await launchMacApp(app.application_id, current);
      if (!current() || !owned) return;
      if (owned.length === 1) {
        showMacWindow({ ...owned[0], icon: owned[0].icon || app.icon });
        onClose();
      } else {
        setWindows(owned);
        setAppFilter(app.application_id);
        setTab("Windows");
        setQuery("");
      }
    } catch (e) {
      if (current()) setError(String(e));
    }
  };
  const matches = (s: string) =>
    s.toLocaleLowerCase().includes(query.toLocaleLowerCase());
  const visibleFiles = listing?.entries.filter((e) => (hidden || !e.name.startsWith(".")) && matches(e.name)) ?? [];
  const visibleApps = apps.filter((a) => matches(a.name));
  const visibleWindows = windows.filter((w) => (!appFilter || w.application_id === appFilter) &&
    matches([w.application_name, w.title].filter(Boolean).join(" ")));
  const empty = { Files: !visibleFiles.length, Apps: !visibleApps.length, Windows: !visibleWindows.length }[tab];
  const tile = "rounded-xl bg-card shadow-sm ring-1 ring-border/70";
  return (
    <Sheet open onClose={onClose} full flush title="Mac workspace" icon={<PanelsLeftBottom className="size-5" />}>
      <div className="flex min-h-0 flex-1 flex-col gap-3 px-5 pb-3 pt-1">
        <nav aria-label="Mac workspace" className="grid grid-cols-3 gap-2">
          {(Object.keys(sections) as Tab[]).map((name) => {
            const Icon = sections[name];
            return (
              <button key={name} aria-pressed={tab === name} onClick={() => switchTab(name)}
                className={tile + " m-pressable flex min-h-12 items-center justify-center gap-1.5 text-sm font-semibold " +
                  (tab === name ? "bg-primary/10 text-primary ring-primary/40" : "text-muted-foreground")}>
                <Icon className="size-4 shrink-0" />{name}
              </button>
            );
          })}
        </nav>
        <label className="relative flex items-center">
          <Search aria-hidden className="pointer-events-none absolute left-3 size-4 text-muted-foreground" />
          <TextInput type="search" className="h-11 rounded-xl border-border/70 bg-muted/50 pl-9"
            aria-label={"Search " + tab} placeholder={"Search " + tab.toLowerCase()} value={query}
            onChange={(e) => setQuery(e.target.value)} />
        </label>
        {tab === "Files" && (
          <>
            <div className="flex items-center">
              <IconButton label="Parent folder" icon={ArrowUp} disabled={!listing || listing.path === "/"}
                onClick={() => { if (listing) setPath(parent(listing.path)); setQuery(""); }} />
              <button aria-label="Go to folder" className="m-pressable min-w-0 flex-1 truncate py-2 text-left text-sm font-semibold"
                onClick={() => startEdit("Go to folder", listing?.path ?? path)}>{listing?.path ?? path}</button>
              <IconButton label="Show hidden files" icon={Eye} aria-pressed={hidden}
                className={hidden ? "bg-primary/10 text-primary" : "text-muted-foreground"} onClick={() => setHidden(!hidden)} />
              <IconButton label="New folder" icon={FolderPlus} onClick={() => startEdit("Folder")} />
            </div>
            {pending && listing && (
              <div className="flex gap-2">
                <MButton variant="secondary" size="sm"
                  onClick={async () => {
                    if (
                      await changeFile(pending.op, pending.path, listing.path)
                    )
                      setPending(null);
                  }}
                >
                  Paste here
                </MButton>
                <MButton variant="secondary" size="sm" onClick={() => setPending(null)}>Cancel</MButton>
              </div>
            )}
          </>
        )}
        {tab === "Windows" && appFilter && (
          <button
            className="self-start text-sm text-primary"
            onClick={() => setAppFilter("")}
          >
            Show all windows
          </button>
        )}
        {edit && (
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <TextInput
              aria-label={edit}
              placeholder={edit}
              value={value}
              autoFocus
              onChange={(e) => setValue(e.target.value)}
            />
            <MButton type="submit">
              {edit === "Go to folder" ? "Go" : "Save"}
            </MButton>
            <MButton type="button" onClick={() => setEdit(null)}>
              Cancel
            </MButton>
          </form>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error} <button onClick={() => refresh((n) => n + 1)}>Retry</button>
          </p>
        )}
        {busy && (
          <p role="status" className="text-sm text-muted-foreground">
            Loading…
          </p>
        )}
        {progress && (
          <p role="status" className="text-xs">
            {progress}
          </p>
        )}
        <div className="flex items-center justify-between">
          <SectionLabel>{{ Files: "Folder contents", Apps: "Applications", Windows: "Open windows" }[tab]}</SectionLabel>
          {tab === "Windows" && <IconButton label="Refresh windows" icon={RefreshCw} onClick={() => refresh((n) => n + 1)} />}
        </div>
        <div key={tab} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 pb-2 pt-1">
          {tab === "Files" && listing && <div className="space-y-2">{visibleFiles.map((e) => (
                <div className={tile} key={e.name}>
                  <div className="flex items-center">
                    <button
                      className="m-pressable flex min-h-12 min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left text-sm font-medium"
                      onClick={() => {
                        const p = join(listing.path, e.name);
                        if (e.is_directory) {
                          setPath(p);
                          setQuery("");
                        } else {
                          void previewOnMac(p);
                          onClose();
                        }
                      }}
                    >
                      <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-muted/50">
                        {e.is_directory ? <Folder className="size-5 text-primary" /> : <File className="size-5 text-muted-foreground" />}
                      </span>
                      <span className="line-clamp-2 break-all">{e.name}</span>
                    </button>
                    <button
                      className="m-pressable p-3 text-muted-foreground"
                      aria-label={"Actions for " + e.name}
                      onClick={() => {
                        setActions(actions?.name === e.name ? null : e);
                        setEdit(null);
                      }}
                    >
                      <MoreHorizontal className="size-5" />
                    </button>
                  </div>
                  {actions?.name === e.name && (
                    <div className="flex flex-wrap gap-2 px-3 pb-3">
                      <MButton variant="secondary" size="sm"
                        onClick={() =>
                          showAlert(
                            "Properties",
                            [
                              join(listing.path, e.name),
                              e.is_directory
                                ? "Folder"
                                : e.size.toLocaleString() + " bytes",
                              new Date(e.modified_at_millis).toLocaleString(),
                            ].join("\n"),
                          )
                        }
                      >
                        Properties
                      </MButton>
                      <MButton variant="secondary" size="sm" onClick={() => startEdit("Rename", e.name)}>
                        Rename
                      </MButton>
                      {(["copy", "move"] as const).map((op) => (
                        <MButton variant="secondary" size="sm"
                          key={op}
                          onClick={() => {
                            setPending({
                              op,
                              path: join(listing.path, e.name),
                            });
                            setActions(null);
                          }}
                        >
                          {op === "copy" ? "Copy" : "Move"}
                        </MButton>
                      ))}
                      {!e.is_directory && (
                        <MButton variant="secondary" size="sm"
                          disabled={!!progress}
                          onClick={() => void download(e)}
                        >
                          Download
                        </MButton>
                      )}
                      <MButton variant="secondary" size="sm"
                        onClick={() =>
                          void changeFile("open", join(listing.path, e.name))
                        }
                      >
                        Open on Mac
                      </MButton>
                      <MButton variant="destructive" size="sm"
                        onClick={async () => {
                          if (
                            await confirm(
                              "Move to Trash?",
                              e.name,
                              "Move to Trash",
                              true,
                            )
                          )
                            await changeFile(
                              "delete",
                              join(listing.path, e.name),
                            );
                        }}
                      >
                        Trash
                      </MButton>
                    </div>
                  )}
                </div>
              ))}</div>}
          {tab === "Apps" && (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {visibleApps.map((app) => (
                <button key={app.application_id} onClick={() => void launch(app)}
                  className={tile + " m-pressable flex min-h-12 min-w-0 items-center gap-2 px-2.5 py-2 text-left"}>
                  <MacAppIcon icon={app.icon} className="size-8 shrink-0 object-contain" />
                  <span className="line-clamp-2 text-sm font-semibold">{app.name}</span>
                </button>
              ))}
            </div>
          )}
          {tab === "Windows" && (
            <div className="space-y-2">
              {visibleWindows.map((w) => (
                <button key={w.id} onClick={() => { showMacWindow(w); onClose(); }}
                  className={tile + " m-pressable flex min-h-12 w-full items-center gap-3 px-2.5 py-2 text-left"}>
                  <MacAppIcon icon={w.icon} className="size-8 shrink-0 object-contain" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold">{w.title || w.application_name}</span>
                    {w.title && w.application_name && <span className="block truncate text-xs text-muted-foreground">{w.application_name}</span>}
                  </span>
                  <ChevronRight className="size-4 text-muted-foreground" />
                </button>
              ))}
            </div>
          )}
          {!busy && !error && empty && <p role="status" className="py-6 text-center text-sm text-muted-foreground">
            {query ? "No matches." : { Files: "This folder is empty.", Apps: "No applications found.", Windows: "No open windows match." }[tab]}
          </p>}
        </div>
      </div>
    </Sheet>
  );
}
