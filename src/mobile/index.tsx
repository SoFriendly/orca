import { useState } from "react";
import { ShortcutDock, ShortcutNavigation } from "./components/ShortcutNavigation";
import { MouseCursor } from "./components/PointingStick";
// The phone app. Orca on a phone is a remote for Orca on a computer: every
// git command, terminal and assistant runs there and is driven from here.
import { useEffect, useRef, lazy, Suspense } from "react";
import ReactDOM from "react-dom/client";
import "./mobile.css";
import { initializeChrome } from "./native/chrome";
import { initConnection, useConnectionStore } from "./stores/connectionStore";
import { useGitStore } from "./stores/gitStore";
import { useTerminalStore } from "./stores/terminalStore";
import { useThemeStore } from "./stores/themeStore";
import { useUiStore } from "./stores/uiStore";
import { TabBar } from "./components/chrome";
import { DialogHost, NativeBarButtons } from "./components/ui";
import { BranchPicker, ProjectSwitcher, useBarActions } from "./components/common";
import ProjectsScreen from "./screens/ProjectsScreen";
import ConnectSheet from "./screens/ConnectSheet";
import DesktopSheet from "./screens/DesktopSheet";
import SettingsSheet from "./screens/SettingsSheet";

// xterm and the diff views are only needed once a project is open.
const GitScreen = lazy(() => import("./screens/GitScreen"));
const AssistantScreen = lazy(() => import("./screens/AssistantScreen"));
const TerminalScreen = lazy(() => import("./screens/TerminalScreen"));

// Size the app to the visual viewport: on iOS the keyboard covers the page
// instead of resizing it, and only the visual viewport knows.
function trackViewport() {
  const viewport = window.visualViewport;
  const root = document.documentElement;
  const update = () => {
    const height = viewport?.height ?? window.innerHeight;
    root.style.setProperty("--app-height", `${height}px`);
    root.style.setProperty("--app-top", `${viewport?.offsetTop ?? 0}px`);
    const keyboardOpen = window.innerHeight - height > 120;
    root.classList.toggle("keyboard-open", keyboardOpen);
    if (keyboardOpen !== useUiStore.getState().keyboardOpen) useUiStore.setState({ keyboardOpen });
    // iOS scrolls the page to reveal a focused field; the app handles that itself.
    if (window.scrollY !== 0) window.scrollTo(0, 0);
  };
  viewport?.addEventListener("resize", update);
  viewport?.addEventListener("scroll", update);
  window.addEventListener("resize", update);
  update();
}

function MobileApp() {
  const tab = useUiStore((s) => s.tab);
  const sheet = useUiStore((s) => s.sheet);
  const closeSheet = useUiStore((s) => s.closeSheet);
  const status = useConnectionStore((s) => s.status);
  const activePortalId = useConnectionStore((s) => s.activePortalId);
  const projectPath = useConnectionStore((s) => s.activeProject?.path);
  const barActions = useBarActions();
  const [dock,setDock]=useState<HTMLDivElement|null>(null);
  useEffect(()=>{
    if(!dock)return;
    const size=()=>{
      const edge=document.body.getBoundingClientRect().bottom-dock.getBoundingClientRect().top;
      document.body.style.setProperty("--m-dock-edge",Math.max(0,edge)+"px");
    };
    const observer=new ResizeObserver(size);observer.observe(dock);observer.observe(document.body);size();
    return()=>{observer.disconnect();document.body.style.removeProperty("--m-dock-edge");};
  },[dock,tab,sheet]);


  // Terminals belong to one desktop; drop them when it changes or disconnects.
  useEffect(() => {
    if (status === "connected") return;
    useTerminalStore.getState().reset();
  }, [status, activePortalId]);

  // Clear cached git snapshots when switching desktops.
  useEffect(() => {
    useGitStore.getState().reset(true);
  }, [activePortalId]);

  // Load git for the open project, whichever tab is showing (the branch is in every bar).
  // Hydrate from per-project cache first so switching between open projects is instant.
  useEffect(() => {
    if (status !== "connected" || !projectPath) {
      if (!projectPath) useGitStore.getState().reset();
      return;
    }
    const hadCache = useGitStore.getState().hydrateFromCache(projectPath);
    useGitStore.getState().refresh(projectPath, { quiet: hadCache });
  }, [status, projectPath]);

  // Keep the desktop's project and terminal lists fresh while the app is open.
  useEffect(() => {
    if (status !== "connected") return;
    const timer = setInterval(() => useConnectionStore.getState().requestStatus(), 15_000);
    return () => clearInterval(timer);
  }, [status]);

  // Project tabs stay mounted once visited so terminals keep their scrollback
  // and running assistants aren't torn down by switching tabs.
  return (
    <ShortcutDock.Provider value={dock}><div className="m-app text-foreground">
      <div className="flex min-h-0 flex-1 flex-col">
        {tab === "projects" && <ProjectsScreen key={activePortalId} />}
        <Suspense fallback={null}>
          <Keep visible={tab === "git"}><GitScreen /></Keep>
          <Keep visible={tab === "assistant"}><AssistantScreen active={tab === "assistant"} /></Keep>
          <Keep visible={tab === "terminal"}><TerminalScreen active={tab === "terminal"} /></Keep>
        </Suspense>
      </div>
      {status==="connected" && <div className="m-shortcut-dock" ref={setDock}>
        <div className="m-generic-shortcuts m-capsule-bar flex shrink-0 justify-end px-2 py-1.5">
          <ShortcutNavigation onKeyboard={()=>{
            const field=document.querySelector<HTMLElement>('[role=dialog] input:not([type=checkbox]),input[type=search]');
            field?.focus();
          }} onArrow={s=>{
            const list=document.querySelector<HTMLElement>('[role=dialog] .overflow-y-auto') ?? [...document.querySelectorAll<HTMLElement>('.m-scroll')].find(el=>el.clientHeight);
            list?.scrollBy({top:s.endsWith("A")?-70:s.endsWith("B")?70:0});
          }}/>
        </div>
      </div>}
      {status === "connected" && <MouseCursor />}
      <TabBar />
      <NativeBarButtons {...barActions} />
      <ProjectSwitcher />
      <BranchPicker />
      <ConnectSheet open={sheet === "connect"} onClose={closeSheet} />
      <SettingsSheet open={sheet === "settings"} onClose={closeSheet} />
      {sheet === "desktop" && status === "connected" && <DesktopSheet key={useConnectionStore.getState().activePortalId} onClose={closeSheet} />}
      <DialogHost />
    </div></ShortcutDock.Provider>
  );
}

/** Mount on first visit, then hide instead of unmounting. */
function Keep({ visible, children }: { visible: boolean; children: React.ReactNode }) {
  const seen = useRef(false);
  if (visible) seen.current = true;
  if (!seen.current) return null;
  return (
    <div className="min-h-0 flex-1 flex-col" style={{ display: visible ? "flex" : "none" }}>
      {children}
    </div>
  );
}

export async function startMobileApp(rootElement: HTMLElement) {
  const root = document.documentElement;
  root.classList.add("orca-mobile");
  // index.html starts in the desktop's dark theme; the saved phone theme replaces it.
  root.classList.remove("dark");
  useThemeStore.getState().apply();

  // Let the page draw under the status bar and home indicator; CSS pads for them.
  document
    .querySelector('meta[name="viewport"]')
    ?.setAttribute("content", "width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover");

  // Restore last tab only if there's a paired desktop and restored project; otherwise start on Projects.
  const { activePortalId, activeProject } = useConnectionStore.getState();
  if (!activePortalId || !activeProject) {
    useUiStore.setState({ tab: "projects" });
  }

  trackViewport();
  await initializeChrome();
  initConnection();

  ReactDOM.createRoot(rootElement).render(<MobileApp />);
}
