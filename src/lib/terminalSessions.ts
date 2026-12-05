export interface TerminalSession {
  id: string;
  title: string;
  assistantCommand?: string;
  cwd: string;
  type: "shell" | "assistant";
  projectId?: string | null;
  spawnedByPhone?: boolean;
  cols?: number;
  rows?: number;
}

interface ProjectLocation {
  id: string;
  path: string;
  folders?: { path: string }[] | null;
}

function normalizePath(path: string) {
  const windows = /^[a-z]:[\\/]/i.test(path) || path.startsWith("\\\\");
  return (windows ? path.split("\\").join("/").toLowerCase() : path).replace(/\/$/, "");
}

export function belongsToProject(session: TerminalSession, project: ProjectLocation, projects: ProjectLocation[] = []) {
  if (session.projectId) {
    if (session.projectId === project.id) return true;
    // Trust a different projectId when it belongs to another known project (or no project list
    // was supplied). If the desktop window held a stale/regenerated UUID absent from the DB list,
    // fall through to cwd matching so live sessions still appear.
    if (projects.length === 0 || projects.some((p) => p.id === session.projectId)) return false;
  }
  // Older hosts (or stale projectIds) match by cwd. A nested project's root wins over its parent.
  const cwd = normalizePath(session.cwd);
  const matchLength = (p: ProjectLocation) => Math.max(-1, ...[p.path, ...(p.folders ?? []).map((f) => f.path)]
    .filter(Boolean)
    .map(normalizePath)
    .filter((root) => cwd === root || cwd.startsWith(root + "/"))
    .map((root) => root.length));
  const length = matchLength(project);
  return length >= 0 && !projects.some((p) => p.id !== project.id && matchLength(p) > length);
}

// Readline-style editors: move to the end, then erase back to the beginning.
export const DELETE_INPUT_LINE = "\x05\x15";

export function isTerminalProbeReply(data: string): boolean {
  return (
    data.startsWith("\x1b_G") ||
    data.startsWith("\x1bP") ||
    data.startsWith("\x1b]1337;ReportCellSize=") ||
    /^\x1b\](?:4|10|11|12);/.test(data) ||
    /^\x1b\[[?>][\d;]+[cuS]$/.test(data) ||
    /^\x1b\[[468];[\d;]*t$/.test(data) ||
    /^\x1b\[\??\d+;\d+R$/.test(data) ||
    /^\x1b\[\??\d+;\d+\$y$/.test(data) || /^\x1b\[(?:0|\?997;\d+)n$/.test(data) ||
    data === "\x1b[I" || data === "\x1b[O"
  );
}
