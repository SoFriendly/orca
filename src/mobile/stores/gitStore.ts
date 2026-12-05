import { create } from "zustand";
import type { GitStatus, FileDiff, Branch, Commit, Stash } from "@/types";
import { useConnectionStore } from "./connectionStore";

interface GitStore {
  status: GitStatus | null;
  diffs: FileDiff[];
  branches: Branch[];
  history: Commit[];
  stashes: Stash[];
  loading: boolean;
  error: string | null;
  showBranchPicker: boolean;

  setShowBranchPicker: (show: boolean) => void;
  toggleBranchPicker: () => void;
  reset: (clearCache?: boolean) => void;
  /** Populate from cached project snapshot so switching projects is instant. */
  hydrateFromCache: (projectPath: string) => boolean;
  /** `quiet` refreshes in place, without the loading state (file-watcher updates). */
  refresh: (projectPath: string, options?: { quiet?: boolean }) => Promise<void>;
  commit: (projectPath: string, message: string, files?: string[]) => Promise<void>;
  discardFiles: (projectPath: string, filePaths: string[]) => Promise<void>;
  checkoutBranch: (projectPath: string, branch: string) => Promise<void>;
  createBranch: (projectPath: string, name: string) => Promise<void>;
  pull: (projectPath: string) => Promise<void>;
  push: (projectPath: string) => Promise<void>;
  stashSave: (projectPath: string, message?: string) => Promise<void>;
  stashPop: (projectPath: string, index: number) => Promise<void>;
  stashDrop: (projectPath: string, index: number) => Promise<void>;
  undoLastCommit: (projectPath: string) => Promise<void>;
  revertCommit: (projectPath: string, commitId: string) => Promise<void>;
  generateCommitMessage: (diffs: FileDiff[], forceRefresh?: boolean) => Promise<{ subject: string; description: string }>;
  /** The files one commit changed. Read-only, so it leaves the store alone. */
  getCommitDiff: (projectPath: string, commitId: string) => Promise<FileDiff[]>;
}

const invoke = <T,>(command: string, params?: Record<string, unknown>) =>
  useConnectionStore.getState().invoke<T>(command, params);

const message = (err: unknown, fallback: string) =>
  err instanceof Error ? err.message : typeof err === "string" ? err : fallback;

const EMPTY = { status: null, diffs: [], branches: [], history: [], stashes: [] };
type GitSnapshot = {
  status: GitStatus | null;
  diffs: FileDiff[];
  branches: Branch[];
  history: Commit[];
  stashes: Stash[];
};
const projectCache = new Map<string, GitSnapshot>();
let refreshSeq = 0;

export const useGitStore = create<GitStore>((set, get) => {
  // Run a desktop git command, then reload. `busy` shows the loading state;
  // `rethrow` lets the screen show its own alert.
  const run = async (
    projectPath: string,
    command: string,
    params: Record<string, unknown>,
    fallback: string,
    { busy = true, rethrow = true } = {}
  ) => {
    if (busy) set({ loading: true, error: null });
    try {
      await invoke(command, { repoPath: projectPath, ...params });
      await get().refresh(projectPath, { quiet: !busy });
    } catch (err) {
      // A caller that gets the error shows it itself (an alert); the banner is
      // for failures nobody else will report.
      set({ loading: false, error: rethrow ? null : message(err, fallback) });
      if (rethrow) throw err;
    }
  };

  // The remote the current branch tracks ("origin" when it tracks none), as
  // the desktop's own pull and push use.
  const trackingRemote = async (projectPath: string) => {
    try {
      return (await invoke<string>("get_branch_tracking_remote", { repoPath: projectPath })) || "origin";
    } catch {
      return "origin";
    }
  };

  return {
    ...EMPTY,
    loading: false,
    error: null,
    showBranchPicker: false,

    setShowBranchPicker: (show) => set({ showBranchPicker: show }),
    toggleBranchPicker: () => set((state) => ({ showBranchPicker: !state.showBranchPicker })),
    reset: (clearCache = false) => {
      refreshSeq++;
      if (clearCache) projectCache.clear();
      set({ ...EMPTY, loading: false, error: null, showBranchPicker: false });
    },
    hydrateFromCache: (projectPath) => {
      const cached = projectCache.get(projectPath);
      if (!cached) {
        set({ ...EMPTY, loading: true, error: null, showBranchPicker: false });
        return false;
      }
      set({ ...cached, loading: false, error: null, showBranchPicker: false });
      return true;
    },

    refresh: async (projectPath, { quiet = false } = {}) => {
      const seq = ++refreshSeq;
      if (!quiet) set({ loading: true, error: null });
      try {
        const [status, diffs, branches, history, stashes] = await Promise.all([
          invoke<GitStatus>("get_status", { repoPath: projectPath }),
          invoke<FileDiff[]>("get_diff", { repoPath: projectPath }),
          invoke<Branch[]>("get_branches", { repoPath: projectPath }),
          invoke<Commit[]>("get_history", { repoPath: projectPath, limit: 50 }),
          invoke<Stash[]>("stash_list", { repoPath: projectPath }),
        ]);
        const snapshot = { status, diffs, branches, history, stashes };
        projectCache.set(projectPath, snapshot);
        if (seq !== refreshSeq) return;
        set({ ...snapshot, loading: false, error: null });
      } catch (err) {
        if (seq !== refreshSeq) return;
        set({ loading: false, error: message(err, "Failed to refresh git status") });
      }
    },

    commit: (projectPath, commitMessage, files) =>
      run(projectPath, "commit", { message: commitMessage, files }, "Failed to commit"),
    discardFiles: async (projectPath, filePaths) => {
      const portal = useConnectionStore.getState().activePortalId;
      try {
        await invoke("discard_files", { repoPath: projectPath, filePaths });
      } finally {
        const connection = useConnectionStore.getState();
        if (connection.activePortalId === portal && connection.activeProject?.path === projectPath) {
          await get().refresh(projectPath, { quiet: true });
        }
      }
    },
    checkoutBranch: (projectPath, branch) =>
      run(projectPath, "checkout_branch", { branch }, "Failed to checkout branch"),
    createBranch: (projectPath, name) =>
      run(projectPath, "create_branch", { name }, "Failed to create branch", { busy: false }),
    pull: async (projectPath) =>
      run(projectPath, "pull_remote", { remote: await trackingRemote(projectPath) }, "Failed to pull"),
    push: async (projectPath) => {
      // A branch that has never been pushed has nothing to push to yet: publish it.
      const head = get().branches.find((b) => b.isHead && !b.isRemote);
      if (head && !head.upstream) {
        return run(projectPath, "publish_branch", { remote: "origin" }, "Failed to push");
      }
      return run(projectPath, "push_remote", { remote: await trackingRemote(projectPath) }, "Failed to push");
    },
    stashSave: (projectPath, stashMessage) =>
      run(projectPath, "stash_save", { message: stashMessage || null }, "Failed to stash changes"),
    stashPop: (projectPath, index) => run(projectPath, "stash_pop", { index }, "Failed to pop stash"),
    stashDrop: (projectPath, index) => run(projectPath, "stash_drop", { index }, "Failed to drop stash"),
    undoLastCommit: (projectPath) => run(projectPath, "undo_last_commit", {}, "Failed to undo commit"),
    revertCommit: (projectPath, commitId) =>
      run(projectPath, "revert_commit", { commitId }, "Failed to revert commit"),

    getCommitDiff: (projectPath, commitId) =>
      invoke<FileDiff[]>("get_commit_diff", { repoPath: projectPath, commitId }),

    // The desktop adds its own AI provider and key; none of that lives on the phone.
    generateCommitMessage: async (diffs, forceRefresh = false) => {
      try {
        const result = await invoke<{ subject: string; description?: string }>(
          "generate_commit_message",
          { diffs, forceRefresh }
        );
        return { subject: result.subject, description: result.description || "" };
      } catch (err) {
        throw new Error(message(err, "Failed to generate commit message"));
      }
    },
  };
});
