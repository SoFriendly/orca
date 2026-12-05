import { useState } from "react";
import { Toaster } from "sonner";
import GitPanel, { type RemoteFileBrowser } from "@/components/GitPanel";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useConnectionStore, type DesktopProject, type ProjectFolder } from "../../stores/connectionStore";
import { confirm, showAlert } from "../../stores/uiStore";
import { remote } from "../../lib/remote";
import { writeClipboard } from "../../lib/platform";
import { MButton, Sheet, TextInput } from "../../components/ui";
import type { MobileFileTarget } from "../../components/FileViewerSheet";

const commands: RemoteFileBrowser = {
  invoke: remote.invoke,
  onFilesChanged: (handler) => remote.onMessage((m) => {
    if ((m.type === "git_files_changed" || m.type === "fs_files_changed") && typeof m.repoPath === "string") handler(m.repoPath);
  }),
  confirmDelete: (path) => confirm("Delete file?", path, "Delete", true),
  copyPath: async (path) => {
    try { await writeClipboard(path); }
    catch { showAlert("Copy Path", path); }
  },
};

export default function ProjectFiles({ project, onOpen, onRefresh }: {
  project: DesktopProject;
  onOpen: (file: MobileFileTarget) => void;
  onRefresh: () => void;
}) {
  const [action, setAction] = useState<"Add Folder" | "Save Workspace" | null>(null);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const folders = project.folders?.length ? project.folders : [{ id: project.id, path: project.path, name: project.name }];

  const updateProject = async (patch: { name?: string; addFolder?: ProjectFolder; removeFolder?: string }) => {
    await remote.invoke("update_workspace", { id: project.id, ...patch });
    useConnectionStore.getState().requestStatus();
  };
  const report = (error: unknown) => showAlert("Project Files", String(error));
  const submit = async () => {
    const path = value.trim();
    if (!path || busy) return;
    setBusy(true);
    try {
      if (action === "Add Folder") {
        if (folders.some((f) => f.path === path)) throw new Error("This folder is already in the workspace.");
        const name = path.split(/[\\/]/).filter(Boolean).pop() || path;
        await updateProject({ addFolder: { id: crypto.randomUUID(), path, name } });
      } else {
        await remote.invoke("save_project_file", {
          path, data: { version: 1, name: project.name, folders }, createNew: true,
        });
      }
      setAction(null);
    } catch (err) { report(err); }
    finally { setBusy(false); }
  };

  return (
    <div className="m-project-files flex min-h-0 flex-1 flex-col">
      <TooltipProvider>
        <GitPanel remoteFiles={commands} projectPath={project.path} folders={folders}
          workspaceName={project.name} isGitRepo={false} onRefresh={onRefresh}
          onOpenMarkdown={(path, line) => onOpen({ path, line })}
          onAddFolder={() => { setValue(""); setAction("Add Folder"); }}
          onRenameWorkspace={(name) => { updateProject({ name }).catch(report); }}
          onRemoveFolder={(id) => {
            updateProject({ removeFolder: id }).catch(report);
          }}
          onSaveWorkspace={() => {
            setValue(`${project.path}/${project.name}.orca`);
            setAction("Save Workspace");
          }}
        />
      </TooltipProvider>
      <Toaster />
      <Sheet open={!!action} title={action ?? ""} onClose={() => setAction(null)} dismissable={!busy}>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <label className="block text-sm">Path on desktop
            <TextInput value={value} onChange={(e) => setValue(e.target.value)} autoCapitalize="none" autoCorrect="off" autoFocus />
          </label>
          <MButton disabled={busy || !value.trim()} loading={busy} type="submit">{action}</MButton>
        </form>
      </Sheet>
    </div>
  );
}
