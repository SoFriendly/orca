// Self-check: node --experimental-strip-types src/lib/terminalSessions.check.ts
import assert from "node:assert/strict";
import { belongsToProject, isTerminalProbeReply, type TerminalSession } from "./terminalSessions.ts";

const project = { id: "p", path: "/work/app", folders: [{ path: "/other/lib" }] };
const session: TerminalSession = { id: "s", cwd: "/work/app", title: "Shell", type: "shell" };
assert.ok(belongsToProject(session, project));
assert.ok(belongsToProject({ ...session, cwd: "/other/lib/sub" }, project));
assert.ok(!belongsToProject({ ...session, cwd: "/work/application" }, project));
assert.ok(!belongsToProject({ ...session, projectId: "another" }, project));
assert.ok(belongsToProject({ ...session, projectId: "p", cwd: "/elsewhere" }, project));
assert.ok(belongsToProject({ ...session, cwd: "C:\\WORK\\app\\sub" }, { id: "p", path: "c:\\work\\app" }));

const nested = { id: "nested", path: "/work/app/tools" };
const projects = [project, nested];
const legacy = { ...session, cwd: "/work/app/tools/scripts", type: "assistant" as const };
assert.ok(belongsToProject(legacy, nested, projects));
assert.ok(!belongsToProject(legacy, project, projects));
assert.ok(belongsToProject({ ...legacy, projectId: project.id }, project, projects));
assert.ok(!belongsToProject({ ...legacy, projectId: project.id }, nested, projects));

// Projects sharing the same folder path (e.g. a multi-folder workspace) must not cancel each other out.
const standalone = { id: "chell", path: "/work/chell", folders: [{ path: "/work/chell" }] };
const workspace = { id: "prox", path: "/work/prox", folders: [{ path: "/work/prox" }, { path: "/work/chell" }] };
const chellSession = { ...session, cwd: "/work/chell" };
assert.ok(belongsToProject(chellSession, standalone, [standalone, workspace]));
assert.ok(belongsToProject(chellSession, workspace, [standalone, workspace]));

// A stale/regenerated projectId not present in the DB project list falls back to cwd matching.
const staleSession: TerminalSession = { ...session, cwd: "/work/chell", projectId: "stale-uuid-not-in-db" };
assert.ok(belongsToProject(staleSession, standalone, [standalone, workspace]));
assert.ok(!belongsToProject({ ...staleSession, cwd: "/elsewhere" }, standalone, [standalone, workspace]));

// Codex and Claude query cursor position and keyboard modes while drawing.
for (const reply of ["\x1b[11;4R", "\x1b[?11;4R", "\x1b[?0u", "\x1b[>0;276;0c"]) {
  assert.ok(isTerminalProbeReply(reply));
}
for (const key of ["a", "\r", "\x7f", "\x1b[A", "\x1b[97;5u", "\x1b[200~paste\x1b[201~"]) {
  assert.ok(!isTerminalProbeReply(key));
}
