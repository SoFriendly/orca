// Self-check: node --experimental-strip-types src/lib/terminalSessions.check.ts
import assert from "node:assert/strict";
import { belongsToProject, type TerminalSession } from "./terminalSessions.ts";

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
