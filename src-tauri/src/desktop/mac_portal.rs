use super::{codex_links, AppState};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    process::{Command, Stdio},
    sync::{Arc, LazyLock},
    time::Duration,
};
use tailtop_mac::{
    files,
    platform::{
        macos::{ensure_accessibility, visible_windows, MacOsHost},
        PlatformHost,
    },
    types::{FileOp, Key, Modifier, MouseButton},
};

static HOST: LazyLock<MacOsHost> = LazyLock::new(MacOsHost::new);

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub(super) enum Request {
    Files {
        path: String,
    },
    ChangeFile {
        op: FileOp,
        path: String,
        destination: String,
    },
    Download {
        path: String,
        offset: u64,
    },
    Applications,
    DockApplications,
    Launch {
        id: String,
    },
    Windows,
    Preview {
        path: String,
    },
    Frame {
        window: u64,
        sequence: u64,
    },
    Click {
        window: u64,
        x: f64,
        y: f64,
        button: Option<MouseButton>,
    },
    Scroll {
        window: u64,
        dx: f64,
        dy: f64,
    },
    Key {
        window: u64,
        key: Key,
        #[serde(default)]
        modifiers: Vec<Modifier>,
    },
    Text {
        window: u64,
        text: String,
        #[serde(default)]
        modifiers: Vec<Modifier>,
    },
    History {
        terminal: String,
        title: String,
        before: Option<u64>,
    },
    Resolve {
        terminal: String,
        title: String,
        label: String,
    },
}

fn window_icon(pid: i32) -> Option<String> {
    extern "C" {
        fn tailtop_window_icon(pid: i32) -> *mut std::ffi::c_char;
    }
    let ptr = unsafe { tailtop_window_icon(pid) };
    if ptr.is_null() {
        return None;
    }
    // The AppKit helper returns a strdup of its base64 string.
    let icon = unsafe { std::ffi::CStr::from_ptr(ptr) }.to_string_lossy().into_owned();
    unsafe { libc::free(ptr.cast()) };
    Some(icon)
}

fn preview(path: String) -> Result<Value, String> {
    let file = files::resolve_path(&path)
        .and_then(|p| Ok(p.canonicalize()?))
        .map_err(|e| e.to_string())?;
    if !file.is_file() {
        return Err("Select a file to preview.".into());
    }
    let ext = file
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    if matches!(
        ext.as_str(),
        "pdf" | "png" | "jpg" | "jpeg" | "gif" | "heic" | "tiff" | "webp"
    ) {
        if let Some(app) = tailtop_mac::platform::macos::document_viewer(&file) {
            let existing: std::collections::HashSet<_> = visible_windows()
                .map_err(|e| e.to_string())?
                .into_iter()
                .map(|w| w.window_id())
                .collect();
            files::file_operation(FileOp::Open, &file.to_string_lossy(), "")
                .map_err(|e| e.to_string())?;
            let stem = file.file_stem().unwrap_or_default().to_string_lossy();
            for _ in 0..35 {
                let windows = visible_windows().map_err(|e| e.to_string())?;
                let mut matching = windows.iter().filter(|w| {
                    w.owning_application()
                        .is_some_and(|owner| owner.bundle_identifier() == app)
                        && w.title()
                            .is_some_and(|title| title == name || title == stem)
                        && tailtop_mac::platform::macos::window_document(w)
                            .map_or(!existing.contains(&w.window_id()), |doc| doc == file)
                });
                if let Some(window) = matching.next() {
                    if matching.next().is_none() {
                        return Ok(json!({"id":window.window_id(),"title":name, "icon":window.owning_application().and_then(|a| window_icon(a.process_id()))}));
                    }
                    break;
                }
                std::thread::sleep(Duration::from_millis(120));
            }
        }
    }
    // A separately launched native Quick Look viewer gives us an unambiguous
    // owner even when two worktrees contain documents with identical names.
    let mut child = Command::new("/usr/bin/qlmanage")
        .arg("-p")
        .arg(&file)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let opened = (|| {
        for _ in 0..50 {
            if child.try_wait().map_err(|e| e.to_string())?.is_some() {
                return Err("Quick Look closed before the window opened.".into());
            }
            let windows = visible_windows().map_err(|e| e.to_string())?;
            if let Some(window) = windows.iter().find(|w| {
                w.owning_application()
                    .is_some_and(|a| a.process_id() == child.id() as i32)
            }) {
                return Ok(
                    json!({"id":window.window_id(),"title":name, "icon":window.owning_application().and_then(|a| window_icon(a.process_id()))}),
                );
            }
            std::thread::sleep(Duration::from_millis(120));
        }
        Err(
            "Could not see the Quick Look window. Allow Screen Recording for Tailtop on the Mac."
                .into(),
        )
    })();
    if opened.is_err() {
        let _ = child.kill();
    }
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    opened
}

async fn blocking<F>(work: F) -> Result<Value, String>
where
    F: FnOnce() -> Result<Value, String> + Send + 'static,
{
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

fn conversation(
    state: &AppState,
    id: &str,
    client_title: String,
) -> Result<(PathBuf, String), String> {
    let terminals = state.terminals.lock();
    let terminal = terminals.get(id).ok_or("Terminal closed")?;
    let buffer = terminal.output_buffer.lock();
    let title = if buffer.modes.title.is_empty() {
        client_title
    } else {
        buffer.modes.title.clone()
    };
    Ok((PathBuf::from(&terminal.info.cwd), title))
}

pub(super) async fn dispatch(request: Request, state: &Arc<AppState>) -> Result<Value, String> {
    let host = &*HOST;
    if matches!(
        request,
        Request::Click { .. } | Request::Scroll { .. } | Request::Text { .. } | Request::Key { .. }
    ) && !ensure_accessibility(true)
    {
        return Err("Allow Tailtop in System Settings → Privacy & Security → Accessibility on the Mac to control its windows.".into());
    }
    match request {
        Request::Files { path } => blocking(move || files::list_directory(&path).map(|v| json!(v)).map_err(|e| e.to_string())).await,
        Request::ChangeFile { op, path, destination } => blocking(move || files::file_operation(op,&path,&destination).map(|_| Value::Null).map_err(|e| e.to_string())).await,
        Request::Download { path, offset } => blocking(move || files::read_file(&path,offset,256*1024).map(|f| json!({"data":STANDARD.encode(f.data),"total":f.total_size,"eof":f.eof})).map_err(|e| e.to_string())).await,
        Request::Applications | Request::DockApplications => {
            let apps = if matches!(request, Request::DockApplications) {
                tokio::task::spawn_blocking(tailtop_mac::platform::macos::dock_applications)
                    .await.map_err(|e| e.to_string())?
            } else {
                host.applications(true).await
            }.map_err(|e| e.to_string())?;
            Ok(json!(apps.into_iter().map(|app| json!({
                "name": app.name, "application_id": app.application_id, "icon": STANDARD.encode(app.icon_png)
            })).collect::<Vec<_>>()))
        }
        Request::Launch { id } => host.launch_application(id).await.map(|_| Value::Null).map_err(|e| e.to_string()),
        Request::Windows => {
            let windows = host.windows().await.map_err(|e| e.to_string())?;
            blocking(move || {
                let mut icons = std::collections::HashMap::new();
                Ok(Value::Array(windows.into_iter().map(|window| {
                    let mut row = json!(window);
                    if let Some(pid) = window.owner_pid {
                        row["icon"] = json!(icons.entry(pid).or_insert_with(|| window_icon(pid)));
                    }
                    row
                }).collect()))
            }).await
        }
        Request::Preview { path } => blocking(move || preview(path)).await,
        Request::Frame { window, sequence } => host.capture_preview(window,1440,1440,sequence).await.map(|frame|
            json!({"sequence":frame.sequence,"jpeg":STANDARD.encode(frame.jpeg)})).map_err(|e| e.to_string()),
        Request::Click {window,x,y,button} => host.click(window,x,y,1,button.unwrap_or(MouseButton::Left)).await.map(|_| Value::Null).map_err(|e| e.to_string()),
        Request::Scroll {window,dx,dy} => host.scroll(window,dx,dy).await.map(|_| Value::Null).map_err(|e| e.to_string()),
        Request::Text {window,text,modifiers} => host.input_text(window,text,modifiers).await.map(|_| Value::Null).map_err(|e| e.to_string()),
        Request::Key {window,key,modifiers} => host.input_key(window,key,modifiers).await.map(|_| Value::Null).map_err(|e| e.to_string()),
        Request::History {terminal,title,before} => {
            let (cwd, title) = conversation(state, &terminal, title)?;
            blocking(move || codex_links::history(&cwd,&title,before)).await
        }
        Request::Resolve {terminal,title,label} => {
            let (cwd, title) = conversation(state, &terminal, title)?;
            blocking(move || codex_links::resolve(&cwd,&title,&label).map(|paths| json!(paths))).await
        }
    }
}
