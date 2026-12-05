import { previewOnMac } from "../lib/desktopSurface";
// The Git tab: changed files and their diffs, commit, pull/push, branches,
// history and stashes. Every command runs on the desktop.
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertCircle,
  Archive,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Copy,
  FileText,
  GitCommit,
  Loader2,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Undo2,
} from "lucide-react";
import type { Commit, FileDiff, Stash } from "@/types";
import { isImageFilePath, resolveFilePath } from "@/lib/fileLinks";
import { FileViewerSheet, InlineImageSheet, type MobileFileTarget } from "../components/FileViewerSheet";
import { cn } from "@/lib/utils";
import { useConnectionStore } from "../stores/connectionStore";
import { useGitStore } from "../stores/gitStore";
import { confirm, showAlert, useUiStore } from "../stores/uiStore";
import { haptics, relativeTime, writeClipboard } from "../lib/platform";
import { ProjectBar, ProjectGate } from "../components/common";
import { Badge, IconButton, MButton, SectionLabel, Sheet, TextInput } from "../components/ui";
import { RefreshScroll } from "../components/RefreshScroll";
import { useNativeChrome, primaryHex } from "../native/chrome";
import { useNativeSheets, useNativeSheet } from "../native/sheets";
import { DiffView, MONO_FONT } from "./git/DiffView";

const ProjectFiles = lazy(() => import("./git/ProjectFiles"));

/** At this width the file list and the open file's diff sit side by side. */
const WIDE_QUERY = "(min-width: 700px)";

const CARD = "overflow-hidden rounded-2xl bg-card shadow-sm ring-1 ring-border/70";
const mono = { fontFamily: MONO_FONT };

type FileKind = "added" | "modified" | "deleted";
interface ChangedFile {
  path: string;
  kind: FileKind;
  diff?: FileDiff;
}

const errorText = (err: unknown, fallback: string) =>
  err instanceof Error ? err.message : typeof err === "string" && err ? err : fallback;

const baseName = (path: string) => path.split("/").pop() || path;
// Git timestamps arrive as seconds in a string.
const when = (timestamp: string) => relativeTime(/^\d+$/.test(timestamp) ? Number(timestamp) : timestamp);
const stashTitle = (stash: Stash) => stash.message || `stash@{${stash.index}}`;

function useMediaQuery(query: string) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}

async function copyText(text: string) {
  try {
    await writeClipboard(text);
    haptics.notify("success");
  } catch {
    // No clipboard access: show it, so it can be selected and copied by hand.
    showAlert("Copy", text);
  }
}

/**
 * Every changed file once, in the order git reports them. Desktop Orca has no
 * staging step, so a file that is partly staged is still one row.
 */
function listChangedFiles(
  status: { staged: string[]; unstaged: string[]; untracked: string[] } | null,
  diffs: FileDiff[]
): ChangedFile[] {
  const byPath = new Map(diffs.map((d) => [d.path, d]));
  const untracked = new Set(status?.untracked);
  const paths = new Set([
    ...(status?.staged || []),
    ...(status?.unstaged || []),
    ...(status?.untracked || []),
    ...diffs.map((d) => d.path),
  ]);
  return [...paths].filter(Boolean).map((path) => {
    const diff = byPath.get(path);
    const kind: FileKind =
      diff?.status === "added" || (!diff && untracked.has(path))
        ? "added"
        : diff?.status === "deleted"
          ? "deleted"
          : "modified";
    return { path, kind, diff };
  });
}

/* ------------------------------------------------------------ file list */

function Checkbox({ checked, kind, onToggle, label }: { checked: boolean; kind: FileKind; onToggle: () => void; label: string }) {
  return (
    <button
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      onClick={onToggle}
      className={cn(
        "m-pressable flex size-11 shrink-0 items-center justify-center",
        kind === "added" ? "text-success" : kind === "deleted" ? "text-destructive" : "text-primary"
      )}
    >
      <span
        className={cn(
          "flex size-[22px] items-center justify-center rounded-md border-[1.5px] border-current",
          checked && "bg-current"
        )}
      >
        {checked && <Check className="size-4 text-white" strokeWidth={3} />}
      </span>
    </button>
  );
}

function GitImage({ projectPath, path, revision, diff, onOpen }: {
  projectPath: string;
  path: string;
  revision?: string;
  diff?: FileDiff;
  onOpen?: () => void;
}) {
  const invoke = useConnectionStore((s) => s.invoke);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [zoom, setZoom] = useState(false);
  useEffect(() => {
    let stale = false;
    setError("");
    const load = async () => {
      if (revision) {
        const base64 = await invoke<string>("get_old_file_content", { repoPath: projectPath, filePath: path, revision, maxBytes: 15 * 1024 * 1024 });
        const ext = path.split(".").pop()?.toLowerCase() ?? "";
        const mime = ({ jpg: "jpeg", svg: "svg+xml", ico: "x-icon" } as Record<string, string>)[ext] ?? ext;
        return `data:image/${mime};base64,${base64}`;
      }
      const file = await invoke<{ mime: string; base64: string }>("read_file_base64", { path: resolveFilePath(path, projectPath) });
      return `data:${file.mime};base64,${file.base64}`;
    };
    load().then((src) => { if (!stale) setUrl(src); })
      .catch((err) => { if (!stale) setError(String(err)); });
    return () => { stale = true; };
  }, [invoke, projectPath, path, revision, diff]);
  if (error) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (!url) return <Spinner className="mx-auto my-4 size-5" />;
  return (
    <>
      <button aria-label={`Open ${baseName(path)}`} onClick={onOpen ?? (() => setZoom(true))} className="block w-full rounded-xl border border-border p-2">
        <img src={url} alt={baseName(path)} className="mx-auto max-h-[60vh] max-w-full object-contain" onError={() => setError("This image could not be displayed.")} />
      </button>
      {zoom && <InlineImageSheet image={{ dataUrl: url, title: baseName(path) }} onClose={() => setZoom(false)} />}
    </>
  );
}

function FileRow({
  file,
  checked,
  open,
  wide,
  onToggle,
  onOpen,
  onMenu,
  preview,
}: {
  file: ChangedFile;
  checked: boolean;
  open: boolean;
  wide: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onMenu: () => void;
  preview: ReactNode;
}) {
  const name = baseName(file.path);
  const dir = file.path.slice(0, file.path.length - name.length).replace(/\/$/, "");
  return (
    <div>
      <div className={cn("flex items-center pl-1", wide && open && "bg-primary/10")}>
        <Checkbox
          checked={checked}
          kind={file.kind}
          onToggle={onToggle}
          label={`Select ${file.path}`}
        />
        <button
          className="m-pressable flex min-h-11 min-w-0 flex-1 items-center gap-2 py-1.5 text-left"
          aria-expanded={open}
          onClick={onOpen}
        >
          {!wide && (
            <ChevronRight
              className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
            />
          )}
          <span className="min-w-0 flex-1" style={mono}>
            <span className="block truncate text-sm text-foreground">{name}</span>
            {dir && <span className="block truncate text-[11px] text-muted-foreground">{dir}</span>}
          </span>
          <Badge tone={file.kind === "added" ? "success" : file.kind === "deleted" ? "destructive" : "primary"}>
            {file.kind === "added" ? "A" : file.kind === "deleted" ? "D" : "M"}
          </Badge>
        </button>
        <IconButton icon={MoreHorizontal} label={`Actions for ${file.path}`} className="text-muted-foreground" onClick={onMenu} />
      </div>
      {!wide && open && <div className="mx-3 mb-3">{preview}</div>}
    </div>
  );
}

/* ------------------------------------------------------------- history */

/** What one commit changed, each file's diff a tap away, plus commit actions. */
function CommitSheet({
  projectPath,
  commit,
  isLatest,
  onClose,
}: {
  projectPath: string;
  commit: Commit | null;
  isLatest: boolean;
  onClose: () => void;
}) {
  const [files, setFiles] = useState<FileDiff[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [acting, setActing] = useState<"revert" | "undo" | null>(null);
  const [copied, setCopied] = useState(false);
  const commitId = commit?.id;

  useEffect(() => {
    setFiles(null);
    setError(null);
    setOpen(new Set());
    setActing(null);
    setCopied(false);
    if (!commitId) return;
    let stale = false;
    useGitStore
      .getState()
      .getCommitDiff(projectPath, commitId)
      .then((result) => {
        if (stale) return;
        setFiles(result);
        if (result.length === 1) setOpen(new Set([result[0].path]));
      })
      .catch((err) => !stale && setError(errorText(err, "Failed to load commit")));
    return () => {
      stale = true;
    };
  }, [projectPath, commitId]);

  const toggle = (path: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(path)) next.add(path);
      return next;
    });

  const handleCopy = async () => {
    if (!commit) return;
    await copyText(commit.id);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleRevert = async () => {
    if (!commit || acting) return;
    const ok = await confirm(
      "Revert Commit",
      `Create a new commit reverting ${commit.shortId}?`,
      "Revert",
      true
    );
    if (!ok) return;
    setActing("revert");
    try {
      await useGitStore.getState().revertCommit(projectPath, commit.id);
      haptics.notify("success");
      onClose();
    } catch (err) {
      showAlert("Error", errorText(err, "Failed to revert commit"));
    } finally {
      setActing(null);
    }
  };

  const handleUndo = async () => {
    if (!commit || acting) return;
    const ok = await confirm(
      "Undo Last Commit",
      `Undo ${commit.shortId} and keep its changes in your working tree?`,
      "Undo Commit",
      true
    );
    if (!ok) return;
    setActing("undo");
    try {
      await useGitStore.getState().undoLastCommit(projectPath);
      haptics.notify("success");
      onClose();
    } catch (err) {
      showAlert("Error", errorText(err, "Failed to undo commit"));
    } finally {
      setActing(null);
    }
  };

  return (
    <Sheet open={!!commit} onClose={onClose} title={commit?.shortId ?? ""} icon={<GitCommit className="size-5 text-primary" />} full>
      {commit && (
        <>
          <p className="selectable whitespace-pre-wrap break-words text-[15px] font-medium text-foreground">
            {commit.message.trim()}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {commit.author} • {when(commit.timestamp)}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <MButton
              variant="secondary"
              size="sm"
              icon={copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
              onClick={handleCopy}
            >
              {copied ? "Copied" : "Copy Hash"}
            </MButton>
            <MButton
              variant="outline"
              size="sm"
              loading={acting === "revert"}
              disabled={acting !== null}
              icon={<RotateCcw className="size-3.5" />}
              onClick={handleRevert}
            >
              Revert
            </MButton>
            {isLatest && (
              <MButton
                variant="outline"
                size="sm"
                className="border-destructive/40 text-destructive"
                loading={acting === "undo"}
                disabled={acting !== null}
                icon={<Undo2 className="size-3.5" />}
                onClick={handleUndo}
              >
                Undo Commit
              </MButton>
            )}
          </div>
        </>
      )}
      {error ? (
        <p className="mt-4 text-sm text-destructive">{error}</p>
      ) : !files ? (
        <div className="flex justify-center py-10 text-muted-foreground">
          <Loader2 className="size-5 animate-spin" />
        </div>
      ) : files.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">No file changes</p>
      ) : (
        <div className={cn(CARD, "mt-4 divide-y divide-border/70 bg-transparent")}>
          {files.map((file) => (
            <div key={file.path}>
              <button
                className="m-pressable flex min-h-11 w-full items-center gap-2 px-3 py-1.5 text-left"
                aria-expanded={open.has(file.path)}
                onClick={() => toggle(file.path)}
              >
                <ChevronRight
                  className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open.has(file.path) && "rotate-90")}
                />
                <span className="min-w-0 flex-1 break-all text-[13px] text-foreground" style={mono}>
                  {file.path}
                </span>
                <Badge tone={file.status === "added" ? "success" : file.status === "deleted" ? "destructive" : "primary"}>
                  {file.status === "added" ? "A" : file.status === "deleted" ? "D" : file.status === "renamed" ? "R" : "M"}
                </Badge>
              </button>
              {open.has(file.path) && (commit && isImageFilePath(file.path) ? (
                <div className="mx-3 mb-3">
                  <GitImage projectPath={projectPath} path={file.path} revision={file.status === "deleted" ? `${commit.id}^1` : commit.id} />
                </div>
              ) : <DiffView diff={file} className="mx-3 mb-3" />)}
            </div>
          ))}
        </div>
      )}
    </Sheet>
  );
}

function History({ projectPath, history }: { projectPath: string; history: Commit[] }) {
  const [viewing, setViewing] = useState<{ commit: Commit; isLatest: boolean } | null>(null);

  if (history.length === 0) {
    return (
      <div className={cn(CARD, "flex flex-col items-center py-10 text-muted-foreground")}>
        <GitCommit className="size-8" />
        <p className="mt-4 text-sm">No commit history</p>
      </div>
    );
  }
  return (
    <>
      <div className={cn(CARD, "divide-y divide-border/70")}>
        {history.map((commit, index) => (
          <button
            key={commit.id}
            className="m-pressable flex min-h-11 w-full items-center gap-3 px-3.5 py-2.5 text-left"
            onClick={() => {
              haptics.selection();
              setViewing({ commit, isLatest: index === 0 });
            }}
          >
            <GitCommit className="size-4 shrink-0 text-primary" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-foreground">{commit.message.split("\n")[0]}</span>
              <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                <span style={mono}>{commit.shortId}</span>
                <span>•</span>
                <span>{commit.author}</span>
                <span>•</span>
                <span>{when(commit.timestamp)}</span>
              </span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground/70" />
          </button>
        ))}
      </div>
      <CommitSheet
        projectPath={projectPath}
        commit={viewing?.commit ?? null}
        isLatest={viewing?.isLatest ?? false}
        onClose={() => setViewing(null)}
      />
    </>
  );
}

/* ------------------------------------------------------------- stashes */

function Stashes({ projectPath, stashes }: { projectPath: string; stashes: Stash[] }) {
  const { stashPop, stashDrop } = useGitStore.getState();
  const [selectedStash, setSelectedStash] = useState<Stash | null>(null);

  const pop = async (stash: Stash) => {
    try {
      await stashPop(projectPath, stash.index);
      haptics.notify("success");
    } catch (err) {
      showAlert("Error", errorText(err, "Failed to pop stash"));
    }
  };

  const drop = async (stash: Stash) => {
    try {
      await stashDrop(projectPath, stash.index);
      haptics.notify("warning");
    } catch (err) {
      showAlert("Error", errorText(err, "Failed to drop stash"));
    }
  };

  const useNative = useNativeSheets();
  useNativeSheet(
    "stash-actions",
    !!selectedStash && useNative,
    selectedStash
      ? [
          { id: "header", kind: "header", label: stashTitle(selectedStash), detail: `On ${selectedStash.branch}`, sfSymbol: "archivebox.fill" },
          { id: "pop", label: "Pop Stash", detail: "Apply changes and remove stash", sfSymbol: "arrow.uturn.backward" },
          { id: "drop", label: "Drop Stash", sfSymbol: "trash", destructive: true },
        ]
      : [],
    {
      onClose: () => setSelectedStash(null),
      onRow: (rowId) => {
        const target = selectedStash;
        setSelectedStash(null);
        if (!target) return;
        if (rowId === "pop") pop(target);
        else if (rowId === "drop") drop(target);
      },
    },
    primaryHex()
  );

  if (stashes.length === 0) return null;

  const openMenu = (stash: Stash) => {
    haptics.impact("light");
    if (useNative) {
      setSelectedStash(stash);
      return;
    }
    showAlert(stashTitle(stash), `On ${stash.branch}`, [
      { text: "Pop (apply & remove)", onPress: () => pop(stash) },
      { text: "Drop", style: "destructive", onPress: () => drop(stash) },
      { text: "Cancel", style: "cancel" },
    ]);
  };

  return (
    <section>
      <SectionLabel className="mb-2">Stashes ({stashes.length})</SectionLabel>
      <div className={cn(CARD, "divide-y divide-border/70")}>
        {stashes.map((stash) => (
          <button
            key={stash.index}
            className="m-pressable flex min-h-11 w-full items-center gap-3 px-3.5 py-2.5 text-left"
            onClick={() => openMenu(stash)}
          >
            <Archive className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm text-foreground">{stashTitle(stash)}</span>
              <span className="mt-0.5 block truncate text-xs text-muted-foreground">{stash.branch}</span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground/70" />
          </button>
        ))}
      </div>
    </section>
  );
}

/* --------------------------------------------------------------- panel */

function Segment({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      role="tab"
      aria-selected={active}
      onClick={() => {
        haptics.selection();
        onClick();
      }}
      className={cn(
        "m-pressable flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-medium transition-colors",
        active ? "bg-card text-foreground shadow-sm" : "text-muted-foreground"
      )}
    >
      {children}
    </button>
  );
}

function GitPanel({ projectPath }: { projectPath: string }) {
  const nativeChrome=useNativeChrome();
  const project = useConnectionStore((s) => s.activeProject);
  const [viewer, setViewer] = useState<MobileFileTarget | null>(null);
  const openTarget = (file: MobileFileTarget) => {
    if (useConnectionStore.getState().macDesktop && !file.line) void previewOnMac(file.path);
    else setViewer(file);
  };
  const viewFile = (path: string) => openTarget({ path: resolveFilePath(path, projectPath) });
  const gitStatus = useGitStore((s) => s.status);
  const diffs = useGitStore((s) => s.diffs);
  const history = useGitStore((s) => s.history);
  const stashes = useGitStore((s) => s.stashes);
  const loading = useGitStore((s) => s.loading);
  const error = useGitStore((s) => s.error);
  const { refresh, commit, discardFiles, pull, push, stashSave, generateCommitMessage } = useGitStore.getState();
  const visible = useUiStore((s) => s.tab === "git");
  const wide = useMediaQuery(WIDE_QUERY);

  const [tab, setTab] = useState<"changes" | "history" | "files">("changes");
  const [subject, setSubject] = useState("");
  const [description, setDescription] = useState("");
  const [generating, setGenerating] = useState(false);
  const [busy, setBusy] = useState<"refresh" | "commit" | "discard" | "pull" | "push" | "stash" | null>(null);
  // Files left out of the commit. Everything else is in, including files that
  // show up later, so a background refresh never undoes a choice.
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [activePath, setActivePath] = useState<string | null>(null);
  const [fileMenuTarget, setFileMenuTarget] = useState<ChangedFile | null>(null);

  const files = useMemo(() => listChangedFiles(gitStatus, diffs), [gitStatus, diffs]);
  const selected = useMemo(() => files.filter((f) => !excluded.has(f.path)), [files, excluded]);
  const selectedDiffs = useMemo(() => selected.flatMap((f) => (f.diff ? [f.diff] : [])), [selected]);
  const hasChanges = files.length > 0;
  const activeFile = files.find((f) => f.path === activePath) ?? files[0];

  // Forget choices about files that are no longer changed.
  useEffect(() => {
    const paths = new Set(files.map((f) => f.path));
    const prune = (prev: Set<string>) => {
      const next = new Set([...prev].filter((p) => paths.has(p)));
      return next.size === prev.size ? prev : next;
    };
    setExcluded(prune);
    setExpanded(prune);
  }, [files]);

  /* ---- commit message ---- */

  const subjectRef = useRef(subject);
  subjectRef.current = subject;
  const generation = useRef(0);
  const lastDiffsHash = useRef("");
  const hasGenerated = useRef(false);

  const fallbackSubject = (paths: string[]) =>
    `Update ${paths.slice(0, 3).map(baseName).join(", ")}${paths.length > 3 ? "..." : ""}`;

  const generate = async (auto: boolean) => {
    const run = ++generation.current;
    const paths = selected.map((f) => f.path);
    setGenerating(true);
    try {
      const result = await generateCommitMessage(selectedDiffs, !auto);
      if (run !== generation.current) return;
      // Someone who started typing while it was thinking keeps what they typed.
      if (auto && subjectRef.current.trim()) return;
      setSubject(result.subject);
      setDescription(result.description);
      if (!auto) haptics.notify("success");
    } catch (err) {
      if (run !== generation.current) return;
      if (!auto) {
        showAlert("AI Error", errorText(err, "Failed to generate commit message"));
        haptics.notify("warning");
      }
      if (!auto || !subjectRef.current.trim()) setSubject(fallbackSubject(paths));
    } finally {
      if (run === generation.current) setGenerating(false);
    }
  };

  const handleGenerate = () => {
    haptics.impact("light");
    if (selected.length === 0) {
      return showAlert("No Files Selected", "Please select at least one file to commit.");
    }
    if (selectedDiffs.length === 0) return setSubject(fallbackSubject(selected.map((f) => f.path)));
    generate(false);
  };

  // Draft a message when changes first appear, but only while this tab is showing
  // and never over something already typed.
  const diffsHash = selectedDiffs.map((d) => d.path + d.status).sort().join("\n");
  useEffect(() => {
    if (!hasChanges) {
      generation.current++;
      setGenerating(false);
      setSubject("");
      setDescription("");
      hasGenerated.current = false;
      lastDiffsHash.current = "";
      return;
    }
    if (!visible) return;
    if (!diffsHash) {
      lastDiffsHash.current = "";
      return;
    }
    if (diffsHash === lastDiffsHash.current) return;
    const previous = lastDiffsHash.current;
    lastDiffsHash.current = diffsHash;
    if ((!previous || !hasGenerated.current) && !subjectRef.current.trim()) {
      hasGenerated.current = true;
      generate(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diffsHash, hasChanges, visible]);

  /* ---- actions ---- */

  const during = async (what: NonNullable<typeof busy>, action: () => Promise<void>) => {
    setBusy(what);
    try {
      await action();
    } finally {
      setBusy(null);
    }
  };

  const handleRefresh = () => {
    haptics.impact("light");
    during("refresh", () => refresh(projectPath));
  };

  const handleCommit = () => {
    if (!subject.trim()) return showAlert("Error", "Please enter a commit message");
    if (selected.length === 0) return showAlert("Error", "Please select at least one file to commit");
    const message = description.trim() ? `${subject.trim()}\n\n${description.trim()}` : subject.trim();
    during("commit", async () => {
      try {
        await commit(projectPath, message, selected.map((f) => f.path));
        generation.current++;
        setGenerating(false);
        setSubject("");
        setDescription("");
        haptics.notify("success");
      } catch (err) {
        const text = errorText(err, "Failed to commit");
        haptics.notify("error");
        showAlert(
          "Error",
          text.startsWith("NESTED_REPO:")
            ? `${text.slice("NESTED_REPO:".length)} is a git repository inside this one. Open Tailtop on the desktop to flatten it or add it as a submodule, or leave it out of the commit.`
            : text
        );
      }
    });
  };

  const handlePull = () =>
    during("pull", async () => {
      try {
        await pull(projectPath);
        haptics.notify("success");
      } catch (err) {
        showAlert("Error", errorText(err, "Failed to pull"));
      }
    });

  const handlePush = () =>
    during("push", async () => {
      try {
        await push(projectPath);
        haptics.notify("success");
      } catch (err) {
        showAlert("Error", errorText(err, "Failed to push"));
      }
    });

  const handleStash = () =>
    showAlert(
      "Stash Changes",
      "Stash all uncommitted changes? You can restore them later from the Stashes section.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Stash",
          onPress: () =>
            during("stash", async () => {
              try {
                await stashSave(projectPath);
                haptics.notify("success");
              } catch (err) {
                showAlert("Error", errorText(err, "Failed to stash changes"));
              }
            }),
        },
      ]
    );

  const handleDiscard = async (targets: ChangedFile[]) => {
    if (busy || loading || !targets.length) return;
    const paths = targets.map((file) => file.path);
    const portal = useConnectionStore.getState().activePortalId;
    const title = paths.length === 1 ? "Discard changes to this file?" : `Discard changes to ${paths.length} files?`;
    const warning = paths.some((p) => p.endsWith("/"))
      ? "New files and the contents of selected new folders will be deleted."
      : "New files will be deleted.";
    const ok = await confirm(title, `${warning} This cannot be undone.\n\n${paths.join("\n")}`, "Discard", true);
    const connection = useConnectionStore.getState();
    if (!ok || connection.activePortalId !== portal || connection.activeProject?.path !== projectPath) return;
    await during("discard", async () => {
      try {
        await discardFiles(projectPath, paths);
        haptics.notify("success");
      } catch (err) {
        showAlert("Discard Failed", errorText(err, "Failed to discard changes"));
      }
    });
  };

  const useNativeFileSheet = useNativeSheets();
  useNativeSheet(
    "file-actions",
    !!fileMenuTarget && useNativeFileSheet,
    fileMenuTarget
      ? [
          { id: "header", kind: "header", label: baseName(fileMenuTarget.path), detail: fileMenuTarget.path, sfSymbol: "doc.text" },
          ...(fileMenuTarget.kind === "deleted" || fileMenuTarget.path.endsWith("/") ? [] : [{ id: "open", label: "Open Here", sfSymbol: "doc" }]),
          { id: "copy", label: "Copy Path", sfSymbol: "doc.on.doc" },
          { id: "discard", label: "Discard Changes", sfSymbol: "trash", destructive: true },
        ]
      : [],
    {
      onClose: () => setFileMenuTarget(null),
      onRow: (rowId) => {
        const target = fileMenuTarget;
        setFileMenuTarget(null);
        if (!target) return;
        if (rowId === "open") viewFile(target.path);
        else if (rowId === "copy") copyText(target.path);
        else if (rowId === "discard") handleDiscard([target]);
      },
    },
    primaryHex()
  );

  const showFileMenu = (file: ChangedFile) => {
    haptics.impact("light");
    if (useNativeFileSheet) {
      setFileMenuTarget(file);
      return;
    }
    showAlert(file.path, undefined, [
      ...(file.kind === "deleted" || file.path.endsWith("/") ? [] : [{ text: "Open Here", onPress: () => viewFile(file.path) }]),
      { text: "Copy Path", onPress: () => copyText(file.path) },
      { text: "Discard", style: "destructive", onPress: () => handleDiscard([file]) },
      { text: "Cancel", style: "cancel" },
    ]);
  };

  const toggleSelected = (path: string) => {
    haptics.impact("light");
    setExcluded((prev) => {
      const next = new Set(prev);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  };

  const openFile = (path: string) => {
    setActivePath(path);
    if (wide) return;
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  };

  // With native chrome the git actions are a system menu on a glass button in
  // the bar (or iPhone Duo's rail), not icons in the page.
  const menuActions = useRef<Record<string, () => void>>({});
  menuActions.current = { pull: handlePull, push: handlePush, stash: handleStash, refresh: handleRefresh };
  const ahead = gitStatus?.ahead ?? 0;
  const behind = gitStatus?.behind ?? 0;
  useEffect(() => {
    if (!nativeChrome || !visible) return;
    useUiStore.getState().setScreenMenu({
      label: "Git actions",
      sfSymbol: "ellipsis",
      items: [
        { id: "pull", title: "Pull", sfSymbol: "arrow.down", subtitle: behind ? `${behind} to pull` : undefined },
        { id: "push", title: "Push", sfSymbol: "arrow.up", subtitle: ahead ? `${ahead} to push` : undefined },
        ...(hasChanges ? [{ id: "stash", title: "Stash Changes", sfSymbol: "archivebox" }] : []),
        { id: "refresh", title: "Refresh", sfSymbol: "arrow.clockwise" },
      ],
      onSelect: (id) => menuActions.current[id]?.(),
    });
    return () => useUiStore.getState().setScreenMenu(null);
  }, [visible, hasChanges, ahead, behind]);

  /* ---- pieces ---- */

  const allSelected = selected.length === files.length;
  const renderDiff = (file: ChangedFile) => isImageFilePath(file.path)
    ? <GitImage key={file.path} projectPath={projectPath} path={file.path} revision={file.kind === "deleted" ? "HEAD" : undefined}
        diff={file.diff} onOpen={file.kind === "deleted" ? undefined : () => viewFile(file.path)} />
    : <DiffView key={file.path} diff={file.diff} />;
  const changes = hasChanges ? (
    <section>
      <div className="mb-1 flex flex-wrap items-center gap-x-3">
        <SectionLabel className="mr-auto">Changes ({files.length})</SectionLabel>
        <button
          className="m-pressable -my-2 flex h-11 items-center px-1 text-xs font-medium text-primary"
          onClick={() => {
            haptics.selection();
            setExcluded(allSelected ? new Set(files.map((f) => f.path)) : new Set());
          }}
        >
          {allSelected ? "Deselect All" : "Select All"}
        </button>
        <button
          className="m-pressable -my-2 flex h-11 items-center px-1 text-xs font-medium text-destructive disabled:opacity-40"
          disabled={!!busy || loading || !selected.length}
          onClick={() => handleDiscard(selected)}
        >
          {busy === "discard" ? "Discarding…" : allSelected ? "Discard All" : "Discard Selected"}
        </button>
      </div>
      <div className={cn(CARD, "divide-y divide-border/70")}>
        {files.map((file) => (
          <FileRow
            key={file.path}
            file={file}
            wide={wide}
            checked={!excluded.has(file.path)}
            open={wide ? file.path === activeFile?.path : expanded.has(file.path)}
            onToggle={() => toggleSelected(file.path)}
            onOpen={() => openFile(file.path)}
            preview={renderDiff(file)}
            onMenu={() => showFileMenu(file)}
          />
        ))}
      </div>
    </section>
  ) : gitStatus ? (
    <div className={cn(CARD, "flex flex-col items-center px-4 py-8 text-center")}>
      <div className="flex size-12 items-center justify-center rounded-full bg-success-soft text-success">
        <Check className="size-6" strokeWidth={2.5} />
      </div>
      <p className="mt-3.5 font-semibold text-foreground">Working tree clean</p>
      <p className="mt-1 text-sm text-muted-foreground">No uncommitted changes</p>
    </div>
  ) : loading ? (
    <div className="flex justify-center py-12 text-muted-foreground">
      <Loader2 className="size-6 animate-spin" />
    </div>
  ) : null;

  // The fields and button, without a frame: inline it is a card in the page;
  // beside the diff it is a panel fixed to the bottom of the file column.
  const commitFields = (
    <>
      <div className="relative">
        <TextInput
          placeholder="Summary (required)"
          aria-label="Commit summary"
          autoCapitalize="sentences"
          autoCorrect="on"
          spellCheck
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          disabled={generating}
          className="pr-12"
        />
        <button
          className="m-pressable absolute right-0.5 top-0.5 flex size-11 items-center justify-center rounded-xl text-ai disabled:opacity-60"
          aria-label="Write the commit message with AI"
          onClick={handleGenerate}
          disabled={generating}
        >
          {generating ? <Loader2 className="size-[18px] animate-spin" /> : <Sparkles className="size-[18px]" />}
        </button>
      </div>
      <textarea
        placeholder="Description (optional)"
        aria-label="Commit description"
        rows={wide ? 2 : 3}
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        disabled={generating}
        className={cn(
          "block w-full resize-none rounded-xl border border-input bg-background px-4 py-3 text-foreground outline-none placeholder:text-muted-foreground focus:border-primary disabled:opacity-60",
          wide ? "min-h-16" : "min-h-20"
        )}
      />
      <MButton
        className="w-full"
        onClick={handleCommit}
        loading={busy === "commit"}
        disabled={!!busy || loading || !subject.trim() || selected.length === 0}
      >
        {busy === "commit" ? "Committing..." : `Commit ${selected.length} file${selected.length !== 1 ? "s" : ""}`}
      </MButton>
    </>
  );

  const commitForm = hasChanges && (
    <section>
      <SectionLabel className="mb-2">Commit</SectionLabel>
      <div className={cn(CARD, "space-y-3 p-3")}>{commitFields}</div>
    </section>
  );

  const stashList = <Stashes projectPath={projectPath} stashes={stashes} />;

  const sideBySide = wide && tab === "changes" && hasChanges;

  const toolbar = (
    <div className={cn("shrink-0 px-3 py-2", !sideBySide && "m-content")}>
      <div className="flex items-center justify-between gap-2">
        <div role="tablist" className="inline-flex rounded-xl bg-muted p-0.5">
          <Segment active={tab === "changes"} onClick={() => setTab("changes")}>
            Changes
            {files.length > 0 && (
              <span className="rounded-full bg-primary/15 px-1.5 text-[11px] font-semibold text-primary">
                {files.length}
              </span>
            )}
          </Segment>
          <Segment active={tab === "files"} onClick={() => setTab("files")}>Files</Segment>
          <Segment active={tab === "history"} onClick={() => setTab("history")}>History</Segment>
        </div>
        {nativeChrome ? (
          // The actions are in the bar's menu; this only says when one is running.
          busy && busy !== "commit" && busy !== "discard" ? (
            <div className="flex items-center gap-2 pr-2 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-4 animate-spin" />
              {{ pull: "Pulling...", push: "Pushing...", stash: "Stashing...", refresh: "Refreshing..." }[busy]}
            </div>
          ) : null
        ) : (
          <div className="flex items-center text-muted-foreground">
            {hasChanges && (
              <IconButton
                icon={busy === "stash" ? Spinner : Archive}
                label="Stash changes"
                className="text-muted-foreground"
                disabled={loading}
                onClick={handleStash}
              />
            )}
            <IconButton
              icon={busy === "pull" ? Spinner : ArrowDown}
              label="Pull"
              className="text-muted-foreground"
              disabled={loading}
              onClick={handlePull}
            />
            <IconButton
              icon={busy === "push" ? Spinner : ArrowUp}
              label="Push"
              className="text-muted-foreground"
              disabled={loading}
              onClick={handlePush}
            />
            <IconButton
              icon={busy === "refresh" || (loading && !busy) ? Spinner : RefreshCw}
              label="Refresh"
              className="text-muted-foreground"
              disabled={loading}
              onClick={handleRefresh}
            />
          </div>
        )}
      </div>
    </div>
  );

  const errorBanner = error && (
    <div className={cn("mb-2 shrink-0 px-3", !sideBySide && "m-content")}>
      <div className="flex items-start gap-2 rounded-xl border border-destructive bg-destructive-soft px-3 py-2.5 text-destructive">
        <AlertCircle className="mt-0.5 size-4 shrink-0" />
        <p className="selectable min-w-0 flex-1 whitespace-pre-wrap break-words text-sm">{error}</p>
      </div>
    </div>
  );

  return (
    <>
      {toolbar}
      <FileViewerSheet file={viewer} onClose={() => setViewer(null)} />
      {tab !== "files" && errorBanner}
      {tab === "files" && project ? (
        <Suspense fallback={<Spinner className="m-auto size-5" />}>
          <ProjectFiles project={project} onOpen={openTarget} onRefresh={() => refresh(projectPath, { quiet: true })} />
        </Suspense>
      ) : sideBySide ? (
        <div className="flex min-h-0 flex-1 border-t border-border">
          <div className="flex min-h-0 flex-col border-r border-border" style={{ flex: "none", width: "min(24rem, 42%)" }}>
            <RefreshScroll onRefresh={() => refresh(projectPath, { quiet: true })} style={{ paddingBottom: 0 }}>
              <div className="space-y-5 p-3">
                {changes}
                {stashList}
              </div>
            </RefreshScroll>
            <div
              className="shrink-0 space-y-2 border-t border-border bg-card px-3 pt-3"
              // Down to just above the home indicator, not the whole safe area above it.
              style={{ paddingBottom: "max(calc(var(--m-bottom-inset) - 1.125rem), 0.75rem)" }}
            >
              {commitFields}
            </div>
          </div>
          <div className="m-scroll min-w-0">
            {activeFile && (
              <div className="p-3">
                <div className="mb-2 flex items-center gap-2 px-1">
                  <FileText className="size-4 shrink-0 text-muted-foreground" />
                  <span className="selectable min-w-0 flex-1 break-all text-[13px] text-foreground" style={mono}>
                    {activeFile.path}
                  </span>
                </div>
                {renderDiff(activeFile)}
              </div>
            )}
          </div>
        </div>
      ) : (
        <RefreshScroll onRefresh={() => refresh(projectPath, { quiet: true })}>
          <div className="m-content space-y-5 px-3 pb-2 pt-1">
            {tab === "changes" ? (
              <>
                {changes}
                {stashList}
                {commitForm}
              </>
            ) : (
              <History projectPath={projectPath} history={history} />
            )}
          </div>
        </RefreshScroll>
      )}
    </>
  );
}

function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn(className, "animate-spin")} />;
}

export default function GitScreen() {
  const status = useConnectionStore((s) => s.status);
  const project = useConnectionStore((s) => s.activeProject);
  const ready = status === "connected" && !!project;

  return (
    <>
      <ProjectBar />
      {ready ? <GitPanel key={project.id + project.path} projectPath={project.path} /> : <ProjectGate what="Git" />}
    </>
  );
}
