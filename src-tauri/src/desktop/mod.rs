use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use notify_debouncer_mini::{new_debouncer, DebouncedEventKind};
use parking_lot::Mutex;
use portable_pty::{native_pty_system, CommandBuilder, PtyPair, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tauri::Emitter;
use tauri::Manager;
#[cfg(target_os = "macos")]
use tauri::menu::{Menu, PredefinedMenuItem, Submenu};
// use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
// use tauri::image::Image;
use tauri::menu::MenuItemBuilder;
use uuid::Uuid;

mod database;
mod git;
mod github;
mod kitty_inline;
mod portal;

/// Create a `std::process::Command` that won't spawn a visible console window on Windows.
pub fn cmd_no_window(program: &str) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

use database::Database;
use git::GitService;
use github::GitHubClient;
use portal::Portal;

/// Build an HTTP client with sensible timeouts to prevent hangs on poor networks.
pub(crate) fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .connect_timeout(Duration::from_secs(10))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

// Types for IPC
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectFolder {
    pub id: String,
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(rename = "lastOpened")]
    pub last_opened: String,
    pub folders: Option<Vec<ProjectFolder>>,
}

// Project file format for .orca files
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectFileData {
    pub version: u32,
    pub name: String,
    pub folders: Vec<ProjectFolder>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitStatus {
    pub branch: String,
    pub ahead: u32,
    pub behind: u32,
    pub staged: Vec<String>,
    pub unstaged: Vec<String>,
    pub untracked: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileDiff {
    pub path: String,
    pub status: String,
    pub hunks: Vec<DiffHunk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiffHunk {
    #[serde(rename = "oldStart")]
    pub old_start: u32,
    #[serde(rename = "oldLines")]
    pub old_lines: u32,
    #[serde(rename = "newStart")]
    pub new_start: u32,
    #[serde(rename = "newLines")]
    pub new_lines: u32,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiffLine {
    #[serde(rename = "type")]
    pub line_type: String,
    pub content: String,
    #[serde(rename = "oldLineNo")]
    pub old_line_no: Option<u32>,
    #[serde(rename = "newLineNo")]
    pub new_line_no: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Branch {
    pub name: String,
    #[serde(rename = "isHead")]
    pub is_head: bool,
    #[serde(rename = "isRemote")]
    pub is_remote: bool,
    pub upstream: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Commit {
    pub id: String,
    #[serde(rename = "shortId")]
    pub short_id: String,
    pub message: String,
    pub author: String,
    #[serde(rename = "authorEmail")]
    pub author_email: String,
    pub timestamp: String,
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorktreeInfo {
    pub name: String,
    pub path: String,
    pub branch: Option<String>,
    #[serde(rename = "headSha")]
    pub head_sha: Option<String>,
    #[serde(rename = "isMain")]
    pub is_main: bool,
    #[serde(rename = "isLocked")]
    pub is_locked: bool,
    #[serde(rename = "lockReason")]
    pub lock_reason: Option<String>,
    #[serde(rename = "isPrunable")]
    pub is_prunable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Stash {
    pub index: usize,
    pub message: String,
    pub branch: String,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tag {
    pub name: String,
    #[serde(rename = "commitId")]
    pub commit_id: String,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PullRequest {
    pub number: u64,
    pub title: String,
    pub body: Option<String>,
    pub state: String,
    pub author: String,
    #[serde(rename = "headRef")]
    pub head_ref: String,
    #[serde(rename = "baseRef")]
    pub base_ref: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    pub url: String,
    pub draft: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckRun {
    pub name: String,
    pub status: String,
    pub conclusion: Option<String>,
    #[serde(rename = "htmlUrl")]
    pub html_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitHubUser {
    pub login: String,
    pub name: Option<String>,
    #[serde(rename = "avatarUrl")]
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileTreeNode {
    pub name: String,
    pub path: String,
    #[serde(rename = "isDir")]
    pub is_dir: bool,
    pub children: Option<Vec<FileTreeNode>>,
    pub modified: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContentMatch {
    pub path: String,
    #[serde(rename = "lineNumber")]
    pub line_number: usize,
    pub line: String,
    #[serde(rename = "absolutePath")]
    pub absolute_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContentSearchResult {
    pub matches: Vec<ContentMatch>,
    pub truncated: bool,
}

#[cfg(target_os = "macos")]
mod codex_links;
#[cfg(target_os = "macos")]
mod mac_portal;

#[tauri::command]
async fn desktop_surface(request: serde_json::Value, state: tauri::State<'_, Arc<AppState>>) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let request = serde_json::from_value(request).map_err(|e| e.to_string())?;
        mac_portal::dispatch(request, &state).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (request, state);
        Err("Desktop window sharing requires a Mac.".into())
    }
}

mod replay_modes;
use replay_modes::ReplayBuffer;

// Terminal state management
pub struct TerminalState {
    pub master: Box<dyn portable_pty::MasterPty + Send>,
    pub writer: Box<dyn Write + Send>,
    pub info: TerminalInfo,
    pub started: std::time::Instant,
    output_buffer: Arc<Mutex<ReplayBuffer>>,  // Buffer for recent output (for mobile attach)
    pub child_pid: Option<u32>,  // PID of the child shell process for explicit cleanup
    mobile_controller: Option<u64>,
    pub current_size: (u16, u16),  // Actual PTY (cols, rows)
    pub desktop_size: Option<(u16, u16)>,  // Last (cols, rows) owned by desktop
}

const MAX_OUTPUT_BUFFER_SIZE: usize = 512 * 1024; // 512KB buffer so inline images survive attach replay without sluggish replays

// Terminal info for listing
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TerminalInfo {
    pub id: String,
    pub title: String,
    #[serde(rename = "assistantCommand", skip_serializing_if = "Option::is_none")]
    pub assistant_command: Option<String>,
    pub cwd: String,
    #[serde(rename = "type")]
    pub terminal_type: String,
    #[serde(rename = "projectId")]
    pub project_id: Option<String>,
    #[serde(rename = "spawnedByPhone")]
    pub spawned_by_phone: bool,
    pub cols: u16,
    pub rows: u16,
}

// Git watcher state - holds the debouncer and stop signal
struct GitWatcher {
    _debouncer: notify_debouncer_mini::Debouncer<notify::RecommendedWatcher>,
    _stop_tx: std::sync::mpsc::Sender<()>,
}

// File system watcher state - watches project files for changes
struct FileWatcher {
    users: usize,
    _debouncer: notify_debouncer_mini::Debouncer<notify::RecommendedWatcher>,
    _stop_tx: std::sync::mpsc::Sender<()>,
}

struct AppState {
    terminals: Mutex<HashMap<String, TerminalState>>,
    database: Mutex<Database>,
    portal_enabled: Mutex<bool>,
    git_watchers: Mutex<HashMap<String, GitWatcher>>,
    file_watchers: Mutex<HashMap<String, FileWatcher>>,
    portal: Mutex<Option<Portal>>,
}

// Debug command to print to terminal
#[tauri::command]
fn debug_log(message: String) {
    println!("[DEBUG] {}", message);
}

#[tauri::command]
fn get_home_dir() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    { std::env::var("USERPROFILE").map_err(|_| "Could not find USERPROFILE directory".to_string()) }
    #[cfg(not(target_os = "windows"))]
    { std::env::var("HOME").map_err(|_| "Could not find HOME directory".to_string()) }
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn screen_recording_permission(request: bool) -> bool {
    let access = tailtop_mac::platform::macos::ScreenCaptureAccess;
    if request { access.request() } else { access.preflight() }
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn accessibility_permission(request: bool) -> bool {
    tailtop_mac::platform::macos::ensure_accessibility(request)
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn open_mac_permission_settings(permission: String) -> Result<(), String> {
    let pane = match permission.as_str() {
        "accessibility" => "Privacy_Accessibility",
        "screen_recording" => "Privacy_ScreenCapture",
        _ => return Err("Unknown permission".into()),
    };
    let status = std::process::Command::new("open")
        .arg(format!("x-apple.systempreferences:com.apple.preference.security?{pane}"))
        .status().map_err(|error| error.to_string())?;
    if status.success() { Ok(()) } else { Err("Could not open privacy settings".into()) }
}

/// Request microphone permission on macOS.
/// This triggers the system permission dialog if not already granted.
#[cfg(target_os = "macos")]
#[tauri::command]
fn request_microphone_permission() -> Result<String, String> {
    use std::process::Command;

    // Use AppleScript to trigger the microphone permission dialog
    // This is more reliable than using objc directly
    let script = r#"
        tell application "System Events"
            -- This triggers the microphone permission check
            set frontApp to name of first application process whose frontmost is true
        end tell

        -- Use osascript to check/request microphone access via a helper
        do shell script "osascript -e 'tell application \"System Events\" to return (get volume settings)'"
    "#;

    // Alternative: Use tccutil or direct TCC database check
    // For now, just try to trigger the permission by accessing audio
    let output = Command::new("osascript")
        .arg("-e")
        .arg(r#"
            use framework "AVFoundation"
            set authStatus to current application's AVCaptureDevice's authorizationStatusForMediaType:(current application's AVMediaTypeAudio)
            if authStatus = 0 then
                -- Not determined, request access
                current application's AVCaptureDevice's requestAccessForMediaType:(current application's AVMediaTypeAudio) completionHandler:(missing value)
                return "requested"
            else if authStatus = 3 then
                return "authorized"
            else if authStatus = 2 then
                return "denied"
            else if authStatus = 1 then
                return "restricted"
            else
                return "unknown"
            end if
        "#)
        .output()
        .map_err(|e| format!("Failed to run osascript: {}", e))?;

    if output.status.success() {
        let result = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Ok(result)
    } else {
        let err = String::from_utf8_lossy(&output.stderr);
        Err(format!("osascript failed: {}", err))
    }
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn request_microphone_permission() -> Result<String, String> {
    Ok("not_applicable".to_string())
}

/// Fetch secrets from macOS Keychain for environment variables.
/// Automatically discovers Keychain items with service names starting with "env/"
/// and exports them as environment variables (stripping the "env/" prefix).
/// This runs in Orca's GUI context, so authorization dialogs appear properly.
#[cfg(target_os = "macos")]
fn fetch_keychain_env_vars() -> HashMap<String, String> {
    let mut env_vars = HashMap::new();

    // First, dump keychain metadata to find items with "env/" prefix
    // We use dump-keychain without -d to avoid triggering auth for each item
    let dump_output = std::process::Command::new("/usr/bin/security")
        .args(["dump-keychain"])
        .output();

    let dump_output = match dump_output {
        Ok(o) => o,
        Err(e) => {
            println!("[Keychain] Failed to dump keychain: {}", e);
            return env_vars;
        }
    };

    let dump_text = String::from_utf8_lossy(&dump_output.stdout);

    // Parse dump output to find service names starting with "env/"
    // Format: 0x00000007 <blob>="env/SERVICE_NAME"
    // or: "svce"<blob>="env/SERVICE_NAME"
    let mut service_names: Vec<String> = Vec::new();

    for line in dump_text.lines() {
        let line = line.trim();
        // Look for service attribute (0x00000007 or "svce")
        if (line.contains("0x00000007") || line.contains("\"svce\"")) && line.contains("=\"env/") {
            // Extract the service name between quotes
            if let Some(start) = line.find("=\"env/") {
                let rest = &line[start + 2..]; // skip ="
                if let Some(end) = rest.find('"') {
                    let service = &rest[..end];
                    if !service_names.contains(&service.to_string()) {
                        service_names.push(service.to_string());
                    }
                }
            }
        }
    }

    if service_names.is_empty() {
        return env_vars;
    }

    println!("[Keychain] Found {} env items: {:?}", service_names.len(), service_names);

    // Fetch each secret
    for service in service_names {
        let output = std::process::Command::new("/usr/bin/security")
            .args(["find-generic-password", "-s", &service, "-w"])
            .output();

        if let Ok(output) = output {
            if output.status.success() {
                let secret = String::from_utf8_lossy(&output.stdout).trim().to_string();

                // Derive env var name: "env/PARCEL_API_KEY" -> "PARCEL_API_KEY"
                let env_name = service.strip_prefix("env/").unwrap_or(&service).to_string();

                if !env_name.is_empty() && !secret.is_empty() {
                    println!("[Keychain] Loaded secret for {}", env_name);
                    env_vars.insert(env_name, secret);
                }
            } else {
                let stderr = String::from_utf8_lossy(&output.stderr);
                println!("[Keychain] Failed to get {}: {}", service, stderr.trim());
            }
        }
    }

    env_vars
}

// Terminal commands
#[tauri::command]
fn spawn_terminal(
    shell: String,
    cwd: String,
    cols: Option<u16>,
    rows: Option<u16>,
    args: Option<Vec<String>>,
    is_assistant: Option<bool>,
    project_id: Option<String>,
    title: Option<String>,
    from_mobile: Option<bool>,
    app_handle: tauri::AppHandle,
    state: tauri::State<Arc<AppState>>,
) -> Result<String, String> {
    let id = Uuid::new_v4().to_string();
    let pty_system = native_pty_system();

    // Use provided dimensions or fall back to defaults
    let initial_cols = cols.unwrap_or(80);
    let initial_rows = rows.unwrap_or(24);

    let pty_pair = pty_system
        .openpty(PtySize {
            rows: initial_rows,
            cols: initial_cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;

    println!("DEBUG spawn_terminal - shell: {:?}, args: {:?}", shell, args);

    let mut cmd = if shell.is_empty() {
        // Use default shell
        // On Windows, always use powershell.exe (SHELL env var is a Unix convention
        // and may be set to invalid paths like /usr/bin/bash by Git Bash)
        #[cfg(target_os = "windows")]
        let shell_path = "powershell.exe".to_string();
        #[cfg(not(target_os = "windows"))]
        let shell_path = std::env::var("SHELL").unwrap_or_else(|_| {
            #[cfg(target_os = "macos")]
            { "/bin/zsh".to_string() }
            #[cfg(target_os = "linux")]
            { "/bin/bash".to_string() }
        });
        println!("DEBUG spawn_terminal - using shell: {:?}", shell_path);
        CommandBuilder::new(shell_path)
    } else if let Some(ref arg_list) = args {
        // Args provided separately - use them directly (handles paths with spaces)
        let command = &shell;
        let resolved_command = if command.contains('/') || command.contains('\\') {
            Some(command.to_string())
        } else {
            find_command_path(command).map(|p| p.to_string_lossy().to_string())
        };

        println!("DEBUG spawn_terminal - resolved command: {:?}", resolved_command);

        if let Some(full_path) = resolved_command {
            let mut cmd = CommandBuilder::new(&full_path);
            for arg in arg_list {
                cmd.arg(arg);
            }
            cmd
        } else {
            // Command not found in PATH - run through shell
            #[cfg(target_os = "windows")]
            let shell_path = "powershell.exe".to_string();
            #[cfg(not(target_os = "windows"))]
            let shell_path = std::env::var("SHELL").unwrap_or_else(|_| {
                #[cfg(target_os = "macos")]
                { "/bin/zsh".to_string() }
                #[cfg(target_os = "linux")]
                { "/bin/bash".to_string() }
            });

            let mut cmd = CommandBuilder::new(&shell_path);

            #[cfg(target_os = "windows")]
            {
                // PowerShell: escape args with double-quotes and use -Command
                let escaped_args: Vec<String> = arg_list.iter()
                    .map(|a| format!("\"{}\"", a.replace("\"", "`\"")))
                    .collect();
                let full_cmd = format!("{} {}", shell, escaped_args.join(" "));
                cmd.args(["-NoLogo", "-Command", &full_cmd]);
            }
            #[cfg(not(target_os = "windows"))]
            {
                // Unix: escape args with single-quotes and use login shell
                let escaped_args: Vec<String> = arg_list.iter()
                    .map(|a| format!("'{}'", a.replace("'", "'\\''")))
                    .collect();
                let full_cmd = format!("{} {}", shell, escaped_args.join(" "));
                cmd.args(["-i", "-l", "-c", &format!("exec {}", full_cmd)]);
            }

            cmd
        }
    } else {
        // Parse the shell command (legacy behavior)
        let parts: Vec<&str> = shell.split_whitespace().collect();
        if parts.is_empty() {
            return Err("Empty command".to_string());
        }

        // Resolve full path for the command if it's not already an absolute path
        let command = parts[0];
        let resolved_command = if command.contains('/') || command.contains('\\') {
            Some(command.to_string())
        } else {
            // Try to find the full path for this command
            find_command_path(command).map(|p| p.to_string_lossy().to_string())
        };

        println!("DEBUG spawn_terminal - resolved command: {:?}", resolved_command);

        if let Some(full_path) = resolved_command {
            // We found the command, run it directly
            let mut cmd = CommandBuilder::new(&full_path);
            for arg in parts.iter().skip(1) {
                cmd.arg(*arg);
            }
            cmd
        } else {
            // Command not found in PATH - run through user's shell
            #[cfg(target_os = "windows")]
            let shell_path = "powershell.exe".to_string();
            #[cfg(not(target_os = "windows"))]
            let shell_path = std::env::var("SHELL").unwrap_or_else(|_| {
                #[cfg(target_os = "macos")]
                { "/bin/zsh".to_string() }
                #[cfg(target_os = "linux")]
                { "/bin/bash".to_string() }
            });

            let mut cmd = CommandBuilder::new(&shell_path);

            #[cfg(target_os = "windows")]
            {
                println!("DEBUG spawn_terminal - running through PowerShell: {}", shell);
                cmd.args(["-NoLogo", "-Command", &shell]);
            }
            #[cfg(not(target_os = "windows"))]
            {
                println!("DEBUG spawn_terminal - running through shell: {} -ilc 'exec {}'", shell_path, shell);
                cmd.args(["-i", "-l", "-c", &format!("exec {}", shell)]);
            }

            cmd
        }
    };

    cmd.cwd(&cwd);

    // Inherit all environment variables from the parent process
    // This ensures keychain-injected secrets and user-configured vars are available
    for (key, value) in std::env::vars() {
        cmd.env(key, value);
    }

    // Set terminal type for proper rendering
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    // xterm.js renders OSC 8 hyperlinks; tell CLIs (supports-hyperlinks, Claude Code) to emit them
    cmd.env("FORCE_HYPERLINK", "1");
    // Codex picks its image protocol from env alone: any TERM_PROGRAM containing "kitty"
    // selects Kitty graphics (rendered by xterm's ImageAddon). Setting it also stops an
    // inherited TERM_PROGRAM (e.g. iTerm.app when launched from a shell) from leaking through.
    cmd.env("TERM_PROGRAM", "chell-kitty");
    cmd.env_remove("TERM_PROGRAM_VERSION");

    // Set UTF-8 locale (Unix only - Windows handles encoding differently)
    #[cfg(not(target_os = "windows"))]
    {
        cmd.env("LANG", "en_US.UTF-8");
        cmd.env("LC_ALL", "en_US.UTF-8");
    }

    // Build a comprehensive PATH that includes common tool locations
    let current_path = std::env::var("PATH").unwrap_or_default();

    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/Users/Shared".to_string());
        let extra_paths = vec![
            format!("{}/bin", home),
            format!("{}/.local/bin", home),
            format!("{}/.cargo/bin", home),
            format!("{}/.pyenv/bin", home),
            format!("{}/.pyenv/shims", home),
            format!("{}/.nvm/versions/node/default/bin", home),
            format!("{}/.opencode/bin", home),
            "/opt/homebrew/bin".to_string(),
            "/opt/homebrew/sbin".to_string(),
            "/usr/local/bin".to_string(),
            "/usr/local/sbin".to_string(),
        ];
        let new_path = format!("{}:{}", extra_paths.join(":"), current_path);
        cmd.env("PATH", new_path);

        // Set HOMEBREW_PREFIX for brew shellenv
        if std::path::Path::new("/opt/homebrew").exists() {
            cmd.env("HOMEBREW_PREFIX", "/opt/homebrew");
            cmd.env("HOMEBREW_CELLAR", "/opt/homebrew/Cellar");
            cmd.env("HOMEBREW_REPOSITORY", "/opt/homebrew");
        } else if std::path::Path::new("/usr/local/Homebrew").exists() {
            cmd.env("HOMEBREW_PREFIX", "/usr/local");
            cmd.env("HOMEBREW_CELLAR", "/usr/local/Cellar");
            cmd.env("HOMEBREW_REPOSITORY", "/usr/local/Homebrew");
        }

        // Set NVM_DIR if it exists
        let nvm_dir = format!("{}/.nvm", home);
        if std::path::Path::new(&nvm_dir).exists() {
            cmd.env("NVM_DIR", &nvm_dir);
        }

        // Set PYENV_ROOT if it exists
        let pyenv_root = format!("{}/.pyenv", home);
        if std::path::Path::new(&pyenv_root).exists() {
            cmd.env("PYENV_ROOT", &pyenv_root);
        }

        // Pre-fetch Keychain secrets and set as environment variables
        // This runs in Orca's GUI context, so authorization dialogs appear properly
        let keychain_vars = fetch_keychain_env_vars();
        for (key, value) in keychain_vars {
            cmd.env(key, value);
        }
    }

    #[cfg(target_os = "linux")]
    {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/home".to_string());
        let mut extra_paths = vec![
            format!("{}/bin", home),
            format!("{}/.local/bin", home),
            format!("{}/.cargo/bin", home),
            format!("{}/.pyenv/bin", home),
            format!("{}/.pyenv/shims", home),
            format!("{}/.nvm/versions/node/default/bin", home),
            format!("{}/.opencode/bin", home),
            "/snap/bin".to_string(),
            "/usr/local/bin".to_string(),
        ];

        // Add NVM_DIR and PYENV_ROOT bin paths if set
        if let Ok(nvm_dir) = std::env::var("NVM_DIR") {
            cmd.env("NVM_DIR", &nvm_dir);
            let nvm_default = format!("{}/versions/node/default/bin", nvm_dir);
            if !extra_paths.contains(&nvm_default) {
                extra_paths.push(nvm_default);
            }
        }
        if let Ok(pyenv_root) = std::env::var("PYENV_ROOT") {
            cmd.env("PYENV_ROOT", &pyenv_root);
            let pyenv_bin = format!("{}/bin", pyenv_root);
            let pyenv_shims = format!("{}/shims", pyenv_root);
            if !extra_paths.contains(&pyenv_bin) {
                extra_paths.push(pyenv_bin);
            }
            if !extra_paths.contains(&pyenv_shims) {
                extra_paths.push(pyenv_shims);
            }
        }

        let new_path = format!("{}:{}", extra_paths.join(":"), current_path);
        cmd.env("PATH", new_path);
    }

    #[cfg(target_os = "windows")]
    {
        let home = std::env::var("USERPROFILE").unwrap_or_else(|_| "C:\\Users".to_string());
        let extra_paths = vec![
            format!("{}\\.cargo\\bin", home),
            format!("{}\\AppData\\Local\\Programs", home),
            format!("{}\\AppData\\Roaming\\npm", home),
            format!("{}\\.local\\bin", home),
        ];
        let new_path = format!("{};{}", extra_paths.join(";"), current_path);
        cmd.env("PATH", new_path);
    }

    // Destructure the PtyPair to separate master and slave
    let PtyPair { master: master_pty, slave: slave_pty } = pty_pair;

    let mut child = slave_pty
        .spawn_command(cmd)
        .map_err(|e| {
            let err_msg = format!("Failed to spawn terminal process: {}", e);
            println!("ERROR spawn_terminal - {}", err_msg);
            err_msg
        })?;

    // Capture the child PID before moving child into the wait thread
    let child_pid = child.process_id();

    // CRITICAL: Drop the slave side after spawning. On Windows ConPTY, keeping
    // the slave handle open prevents output from flowing to the master/reader.
    drop(slave_pty);

    let writer = master_pty.take_writer().map_err(|e| e.to_string())?;
    let mut reader = master_pty.try_clone_reader().map_err(|e| e.to_string())?;

    let terminal_id = id.clone();
    let handle = app_handle.clone();
    let state_for_read = state.inner().clone();

    // Create output buffer for mobile attach replay
    let output_buffer = Arc::new(Mutex::new(ReplayBuffer::default()));
    let output_buffer_clone = output_buffer.clone();

    // Spawn thread to read terminal output
    println!("DEBUG spawn_terminal - starting reader thread for terminal {}", terminal_id);
    thread::spawn(move || {
        let mut buffer = [0u8; 16384]; // Larger buffer for better throughput
        let mut kitty_inliner = kitty_inline::KittyFileInliner::new();
        let event_name = format!("terminal-output-{}", terminal_id);
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => {
                    println!("DEBUG reader thread - terminal {} got EOF", terminal_id);
                    break;
                }
                Ok(n) => {
                    let processed = kitty_inliner.feed(&buffer[..n]);
                    if processed.is_empty() {
                        continue;
                    }
                    // Buffer output and forward to phones if the portal is on. The
                    // buffer lock is held across the forward so a phone attaching
                    // right now gets each chunk once: in its replay or live.
                    // Lock order: portal, then terminals, then a buffer.
                    let forward = *state_for_read.portal_enabled.lock();
                    let portal = state_for_read.portal.lock();
                    let mut buf = output_buffer_clone.lock();
                    buf.append(&processed);
                    if let Some(portal) = portal.as_ref().filter(|_| forward) {
                        portal::forward_terminal_output(portal, &terminal_id, &processed);
                    }
                    drop(portal);

                    // Use base64 encoding for efficient transfer (much smaller than JSON array)
                    let encoded = BASE64.encode(&processed);
                    // Emit to terminal-specific event (for desktop Terminal component)
                    let _ = handle.emit(&event_name, &encoded);
                    drop(buf);
                    // Also emit to generic event with terminal ID (for mobile forwarding)
                    let _ = handle.emit("terminal-output", serde_json::json!({
                        "terminalId": terminal_id,
                        "data": encoded
                    }));
                }
                Err(e) => {
                    println!("DEBUG reader thread - terminal {} read error: {}", terminal_id, e);
                    break;
                }
            }
        }
    });

    let title = title.unwrap_or_else(|| shell.split_whitespace().next().unwrap_or("Shell").to_owned());

    // Keep the assistant identity when the user renames its tab.
    let executable = shell.split_whitespace().next().unwrap_or("")
        .rsplit(['/', '\\']).next().unwrap_or("");
    let executable = executable.strip_suffix(".exe").unwrap_or(executable);
    let assistant_command = ["claude", "agy", "antigravity", "codex", "opencode", "pi", "freehand"]
        .into_iter().find(|name| executable.eq_ignore_ascii_case(name));
    let terminal_type = if is_assistant == Some(true) || assistant_command.is_some() {
        "assistant".to_owned()
    } else {
        "shell".to_owned()
    };

    let spawned_by_phone = from_mobile.unwrap_or(false);
    let terminal_state = TerminalState {
        master: master_pty,
        writer,
        info: TerminalInfo {
            id: id.clone(),
            title,
            assistant_command: assistant_command.map(str::to_owned),
            cwd,
            terminal_type,
            project_id,
            spawned_by_phone,
            cols: initial_cols,
            rows: initial_rows,
        },
        started: std::time::Instant::now(),
        output_buffer,
        child_pid,
        mobile_controller: None,
        current_size: (initial_cols, initial_rows),
        desktop_size: if spawned_by_phone { None } else { Some((initial_cols, initial_rows)) },
    };

    state.terminals.lock().insert(id.clone(), terminal_state);

    terminals_changed(&app_handle, &state);
    let terminal_id_exit = id.clone();
    let state_clone = state.inner().clone();
    thread::spawn(move || {
        let _ = child.wait();
        let removed = state_clone.terminals.lock().remove(&terminal_id_exit);
        if removed.is_some() {
            let _ = app_handle.emit("terminal-exited", terminal_id_exit);
            terminals_changed(&app_handle, &state_clone);
        }
    });

    Ok(id)
}

impl TerminalState {
    fn resize(&mut self, size: (u16, u16)) -> Result<(), String> {
        if size != self.current_size {
            let (cols, rows) = size;
            self.master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
                .map_err(|e| e.to_string())?;
            self.current_size = size;
            self.info.cols = cols;
            self.info.rows = rows;
        }
        Ok(())
    }

    fn use_desktop_size(&mut self) -> Result<(), String> {
        if let Some(size) = self.desktop_size {
            self.resize(size)?;
        }
        self.mobile_controller = None;
        Ok(())
    }
}

#[tauri::command]
fn write_terminal(id: String, data: String, reply: Option<bool>, state: tauri::State<Arc<AppState>>) -> Result<(), String> {
    let mut terminals = state.terminals.lock();
    if let Some(terminal) = terminals.get_mut(&id) {
        if terminal.mobile_controller.is_some() {
            if reply.unwrap_or(false) {
                return Ok(());
            }
            terminal.use_desktop_size()?;
        }
        terminal
            .writer
            .write_all(data.as_bytes())
            .map_err(|e| e.to_string())?;
        terminal.writer.flush().map_err(|e| e.to_string())?;
        Ok(())
    } else {
        Err(format!("Terminal not found: {}", id))
    }
}

#[tauri::command]
fn write_terminal_bytes(id: String, data: Vec<u8>, state: tauri::State<Arc<AppState>>) -> Result<(), String> {
    let mut terminals = state.terminals.lock();
    if let Some(terminal) = terminals.get_mut(&id) {
        terminal
            .writer
            .write_all(&data)
            .map_err(|e| e.to_string())?;
        terminal.writer.flush().map_err(|e| e.to_string())?;
        Ok(())
    } else {
        Err(format!("Terminal not found: {}", id))
    }
}

#[tauri::command]
fn resize_terminal(
    id: String,
    cols: u16,
    rows: u16,
    passive: Option<bool>,
    state: tauri::State<Arc<AppState>>,
) -> Result<(), String> {
    if let Some(terminal) = state.terminals.lock().get_mut(&id) {
        terminal.desktop_size = Some((cols, rows));
        if !passive.unwrap_or(false) || terminal.mobile_controller.is_none() {
            terminal.use_desktop_size()?;
        }
    }
    Ok(())
}

/// Another viewer may already have taken control while this phone was disconnecting.
fn release_mobile_terminal(state: &AppState, id: &str, client_id: u64) {
    if let Some(terminal) = state.terminals.lock().get_mut(id) {
        if terminal.mobile_controller == Some(client_id) {
            let _ = terminal.use_desktop_size();
        }
    }
}

/// Kill a terminal's child process by PID and drop its state
pub fn kill_terminal_process(terminal: TerminalState) {
    if let Some(pid) = terminal.child_pid {
        #[cfg(unix)]
        unsafe {
            libc::kill(pid as i32, libc::SIGHUP);
        }
        #[cfg(windows)]
        {
            // On Windows, dropping the master PTY handle will signal the child
            let _ = pid;
        }
    }
    // Dropping terminal_state closes the master PTY fd, which also signals the child
}

#[tauri::command]
fn kill_terminal(id: String, app: tauri::AppHandle, state: tauri::State<Arc<AppState>>) -> Result<(), String> {
    close_terminals(&app, &state, [id]);
    Ok(())
}

#[tauri::command]
fn kill_terminals(ids: Vec<String>, app: tauri::AppHandle, state: tauri::State<Arc<AppState>>) -> Result<(), String> {
    close_terminals(&app, &state, ids);
    Ok(())
}

fn close_terminals(app: &tauri::AppHandle, state: &AppState, ids: impl IntoIterator<Item = String>) {
    let mut changed = false;
    for id in ids {
        let removed = state.terminals.lock().remove(&id);
        if let Some(terminal) = removed {
            kill_terminal_process(terminal);
            let _ = app.emit("terminal-exited", id);
            changed = true;
        }
    }
    if changed {
        terminals_changed(app, state);
    }
}

#[tauri::command]
fn list_terminals(state: tauri::State<Arc<AppState>>) -> Vec<TerminalInfo> {
    terminal_list(&state)
}

fn terminal_list(state: &AppState) -> Vec<TerminalInfo> {
    let terminals = state.terminals.lock();
    let mut sessions: Vec<_> = terminals.values().collect();
    sessions.sort_by_key(|t| t.started);
    sessions.into_iter().map(|t| t.info.clone()).collect()
}

fn terminals_changed(app: &tauri::AppHandle, state: &AppState) {
    let _ = app.emit("terminals-changed", ());
    if let Some(portal) = state.portal.lock().as_ref() {
        if portal.connected_clients() > 0 {
            portal.broadcast_status(state);
        }
    }
}

#[tauri::command]
fn rename_terminal(id: String, title: String, app: tauri::AppHandle, state: tauri::State<Arc<AppState>>) {
    if let Some(terminal) = state.terminals.lock().get_mut(&id) {
        terminal.info.title = title;
    }
    terminals_changed(&app, &state);
}

// The window subscribes first and ignores live data until this replay marker.
// Holding the same buffer lock as the reader orders the marker between chunks.
#[tauri::command]
fn replay_terminal(id: String, window: tauri::Window, state: tauri::State<Arc<AppState>>) -> Result<(), String> {
    let terminals = state.terminals.lock();
    let terminal = terminals.get(&id).ok_or("Terminal exited")?;
    let buf = terminal.output_buffer.lock();
    window.emit_to(window.label(), &format!("terminal-output-{}", id), serde_json::json!({
        "replay": BASE64.encode(&buf.bytes)
    })).map_err(|e| e.to_string())
}

#[tauri::command]
fn clear_terminals(app: tauri::AppHandle, state: tauri::State<Arc<AppState>>) {
    let ids: Vec<_> = state.terminals.lock().keys().cloned().collect();
    close_terminals(&app, &state, ids);
}

#[tauri::command]
fn get_terminal_buffer(id: String, state: tauri::State<Arc<AppState>>) -> Result<String, String> {
    let terminals = state.terminals.lock();
    if let Some(terminal) = terminals.get(&id) {
        let buf = terminal.output_buffer.lock();
        // Return base64-encoded buffer content
        Ok(BASE64.encode(&buf.bytes))
    } else {
        Err(format!("Terminal not found: {}", id))
    }
}

// Git commands
#[tauri::command]
fn is_git_repo(path: String) -> Result<bool, String> {
    GitService::is_git_repo(&path)
}

#[tauri::command]
async fn get_status(repo_path: String) -> Result<GitStatus, String> {
    tokio::task::spawn_blocking(move || GitService::get_status(&repo_path))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn get_diff(repo_path: String) -> Result<Vec<FileDiff>, String> {
    tokio::task::spawn_blocking(move || GitService::get_diff(&repo_path))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn commit(repo_path: String, message: String, files: Option<Vec<String>>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || GitService::commit(&repo_path, &message, files))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn flatten_nested_repo(repo_path: String, nested_path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || GitService::flatten_nested_repo(&repo_path, &nested_path))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn add_as_submodule(repo_path: String, nested_path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || GitService::add_as_submodule(&repo_path, &nested_path))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
fn get_branches(repo_path: String) -> Result<Vec<Branch>, String> {
    GitService::get_branches(&repo_path)
}

#[tauri::command]
async fn checkout_branch(repo_path: String, branch: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || GitService::checkout_branch(&repo_path, &branch))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
fn create_branch(repo_path: String, name: String) -> Result<(), String> {
    GitService::create_branch(&repo_path, &name)
}

#[tauri::command]
async fn get_history(repo_path: String, limit: u32) -> Result<Vec<Commit>, String> {
    tokio::task::spawn_blocking(move || GitService::get_history(&repo_path, limit))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
async fn get_commit_diff(repo_path: String, commit_id: String) -> Result<Vec<FileDiff>, String> {
    tokio::task::spawn_blocking(move || GitService::get_commit_diff(&repo_path, &commit_id))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
fn discard_file(repo_path: String, file_path: String) -> Result<(), String> {
    GitService::discard_file(&repo_path, &file_path)
}

#[tauri::command]
async fn discard_files(repo_path: String, file_paths: Vec<String>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || GitService::discard_files(&repo_path, &file_paths))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn add_to_gitignore(repo_path: String, pattern: String) -> Result<(), String> {
    GitService::add_to_gitignore(&repo_path, &pattern)
}

#[tauri::command]
fn get_remote_url(repo_path: String) -> Result<String, String> {
    GitService::get_remote_url(&repo_path)
}

#[tauri::command]
fn discard_hunk(
    repo_path: String,
    file_path: String,
    old_start: i32,
    old_lines: i32,
    new_start: i32,
    new_lines: i32,
    lines: Vec<String>,
) -> Result<(), String> {
    GitService::discard_hunk(&repo_path, &file_path, old_start, old_lines, new_start, new_lines, lines)
}

#[tauri::command]
fn checkout_commit(repo_path: String, commit_id: String) -> Result<(), String> {
    GitService::checkout_commit(&repo_path, &commit_id)
}

#[tauri::command]
fn reset_to_commit(repo_path: String, commit_id: String, mode: String) -> Result<(), String> {
    GitService::reset_to_commit(&repo_path, &commit_id, &mode)
}

#[tauri::command]
fn revert_commit(repo_path: String, commit_id: String) -> Result<(), String> {
    GitService::revert_commit(&repo_path, &commit_id)
}

#[tauri::command]
async fn get_file_tree(path: String, show_hidden: bool) -> Result<Vec<FileTreeNode>, String> {
    tokio::task::spawn_blocking(move || {
        use std::fs;
        use std::path::Path;

        const FILE_COUNT_CAP: usize = 50_000;

        fn build_tree(dir_path: &Path, base_path: &Path, depth: usize, show_hidden: bool, count: &mut usize) -> Result<Vec<FileTreeNode>, String> {
            if depth > 10 || *count >= FILE_COUNT_CAP {
                return Ok(vec![]);
            }

            let mut nodes = Vec::new();
            let entries = fs::read_dir(dir_path).map_err(|e| e.to_string())?;

            for entry in entries {
                if *count >= FILE_COUNT_CAP {
                    break;
                }

                let entry = entry.map_err(|e| e.to_string())?;
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().to_string();

                if !show_hidden && name.starts_with('.') {
                    continue;
                }

                if name == "node_modules" || name == "target" || name == "__pycache__" || name == "dist" || name == "build" {
                    continue;
                }

                *count += 1;

                let relative_path = path.strip_prefix(base_path)
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|_| name.clone());

                let is_dir = path.is_dir();
                let modified = fs::metadata(&path)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs_f64());
                let children = if is_dir {
                    Some(build_tree(&path, base_path, depth + 1, show_hidden, count)?)
                } else {
                    None
                };

                nodes.push(FileTreeNode {
                    name,
                    path: relative_path,
                    is_dir,
                    children,
                    modified,
                });
            }

            nodes.sort_by(|a, b| {
                match (a.is_dir, b.is_dir) {
                    (true, false) => std::cmp::Ordering::Less,
                    (false, true) => std::cmp::Ordering::Greater,
                    _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
                }
            });

            Ok(nodes)
        }

        let mut count = 0usize;
        let path = Path::new(&path);
        build_tree(path, path, 0, show_hidden, &mut count)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

fn search_file_contents_sync(path: String, query: String, show_hidden: bool, max_results: Option<usize>) -> Result<ContentSearchResult, String> {
    use std::fs;
    use std::io::{BufRead, BufReader};
    use std::path::Path;

    let max = max_results.unwrap_or(100);
    let query_lower = query.to_lowercase();
    let mut matches: Vec<ContentMatch> = Vec::new();
    let mut truncated = false;

    let binary_extensions = [
        ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico", ".bmp", ".tiff", ".tif", ".psd", ".ai",
        ".mp4", ".mov", ".avi", ".mkv", ".webm", ".mp3", ".wav", ".ogg", ".flac", ".aac", ".m4a",
        ".zip", ".tar", ".gz", ".bz2", ".7z", ".rar", ".xz", ".dmg", ".iso",
        ".exe", ".dll", ".so", ".dylib", ".bin", ".app", ".deb", ".rpm", ".msi",
        ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp",
        ".ttf", ".otf", ".woff", ".woff2", ".eot",
        ".sqlite", ".db", ".pyc", ".class", ".o", ".a", ".wasm",
    ];

    fn walk_dir(
        dir_path: &Path,
        base_path: &Path,
        query_lower: &str,
        show_hidden: bool,
        binary_extensions: &[&str],
        matches: &mut Vec<ContentMatch>,
        max: usize,
        truncated: &mut bool,
        depth: usize,
    ) {
        if depth > 10 || *truncated {
            return;
        }

        let entries = match fs::read_dir(dir_path) {
            Ok(e) => e,
            Err(_) => return,
        };

        for entry in entries {
            if matches.len() >= max {
                *truncated = true;
                return;
            }

            let entry = match entry {
                Ok(e) => e,
                Err(_) => continue,
            };

            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();

            if !show_hidden && name.starts_with('.') {
                continue;
            }

            if name == "node_modules" || name == "target" || name == "__pycache__" || name == "dist" || name == "build" || name == ".git" {
                continue;
            }

            if path.is_dir() {
                walk_dir(&path, base_path, query_lower, show_hidden, binary_extensions, matches, max, truncated, depth + 1);
            } else {
                let name_lower = name.to_lowercase();
                if binary_extensions.iter().any(|ext| name_lower.ends_with(ext)) {
                    continue;
                }

                if let Ok(metadata) = fs::metadata(&path) {
                    if metadata.len() > 1_048_576 {
                        continue;
                    }
                }

                let file = match fs::File::open(&path) {
                    Ok(f) => f,
                    Err(_) => continue,
                };

                let reader = BufReader::new(file);
                for (line_idx, line_result) in reader.lines().enumerate() {
                    if matches.len() >= max {
                        *truncated = true;
                        return;
                    }

                    let line = match line_result {
                        Ok(l) => l,
                        Err(_) => break,
                    };

                    if line.to_lowercase().contains(query_lower) {
                        let relative_path = path.strip_prefix(base_path)
                            .map(|p| p.to_string_lossy().to_string())
                            .unwrap_or_else(|_| name.clone());

                        matches.push(ContentMatch {
                            path: relative_path,
                            line_number: line_idx + 1,
                            line: if line.len() > 500 { line[..500].to_string() } else { line },
                            absolute_path: path.to_string_lossy().to_string(),
                        });
                    }
                }
            }
        }
    }

    let base = Path::new(&path);
    walk_dir(base, base, &query_lower, show_hidden, &binary_extensions, &mut matches, max, &mut truncated, 0);

    Ok(ContentSearchResult { matches, truncated })
}

#[tauri::command]
async fn search_file_contents(path: String, query: String, show_hidden: bool, max_results: Option<usize>) -> Result<ContentSearchResult, String> {
    tokio::task::spawn_blocking(move || search_file_contents_sync(path, query, show_hidden, max_results))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
fn delete_file(path: String) -> Result<(), String> {
    use std::fs;
    use std::path::Path;

    let path = Path::new(&path);
    if path.is_dir() {
        fs::remove_dir_all(path).map_err(|e| e.to_string())
    } else {
        fs::remove_file(path).map_err(|e| e.to_string())
    }
}

#[tauri::command]
fn rename_file(old_path: String, new_path: String) -> Result<(), String> {
    use std::fs;

    fs::rename(&old_path, &new_path).map_err(|e| e.to_string())
}

#[tauri::command]
fn edit_file_line(file_path: String, line_number: usize, new_content: String, delete: Option<bool>) -> Result<(), String> {
    use std::fs;
    use std::path::Path;

    let path = Path::new(&file_path);
    let content = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let lines: Vec<&str> = content.lines().collect();

    if line_number == 0 || line_number > lines.len() {
        return Err(format!("Line number {} out of range (1-{})", line_number, lines.len()));
    }

    // Convert to 0-indexed
    let idx = line_number - 1;

    // Create a new vector with the updated line
    let mut new_lines: Vec<String> = lines.iter().map(|s| s.to_string()).collect();

    // Only delete the line when explicitly requested
    if delete.unwrap_or(false) {
        new_lines.remove(idx);
    } else {
        new_lines[idx] = new_content;
    }

    // Write back with proper line endings
    let new_content = new_lines.join("\n");
    fs::write(path, new_content).map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
fn save_clipboard_image(base64: String, mime: String) -> Result<String, String> {
    use std::fs;
    use std::path::PathBuf;

    let base64_data = match base64.find(',') {
        Some(idx) => &base64[idx + 1..],
        None => base64.as_str(),
    };

    let bytes = BASE64
        .decode(base64_data.as_bytes())
        .map_err(|e| e.to_string())?;

    let extension = match mime.as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/bmp" => "bmp",
        "image/svg+xml" => "svg",
        _ => "png",
    };

    let mut dir = std::env::temp_dir();
    dir.push("orca");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let filename = format!("clipboard-{}.{}", Uuid::new_v4(), extension);
    let mut path = PathBuf::from(&dir);
    path.push(filename);

    fs::write(&path, bytes).map_err(|e| e.to_string())?;

    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
fn init_repo(path: String) -> Result<String, String> {
    let path = if let Some(relative) = path.strip_prefix("~/") {
        PathBuf::from(get_home_dir()?)
            .join(relative.trim_start_matches('/'))
            .to_string_lossy()
            .into_owned()
    } else {
        path
    };
    GitService::init_repo(&path)?;
    Ok(path)
}

#[tauri::command]
async fn clone_repo(url: String, path: String) -> Result<String, String> {
    GitService::clone_repo_async(&url, &path).await
}

#[tauri::command]
async fn fetch_remote(repo_path: String, remote: String) -> Result<(), String> {
    GitService::fetch_async(&repo_path, &remote).await
}

#[tauri::command]
async fn pull_remote(repo_path: String, remote: String) -> Result<(), String> {
    GitService::pull_async(&repo_path, &remote).await
}

#[tauri::command]
fn get_branch_tracking_remote(repo_path: String) -> Result<String, String> {
    GitService::get_branch_tracking_remote(&repo_path)
}

#[tauri::command]
async fn push_remote(repo_path: String, remote: String) -> Result<(), String> {
    GitService::push_async(&repo_path, &remote).await
}

#[tauri::command]
async fn publish_branch(repo_path: String, remote: String) -> Result<(), String> {
    GitService::publish_branch_async(&repo_path, &remote).await
}

// Stash commands
#[tauri::command]
fn stash_save(repo_path: String, message: Option<String>) -> Result<(), String> {
    GitService::stash_save(&repo_path, message.as_deref())
}

#[tauri::command]
fn stash_list(repo_path: String) -> Result<Vec<Stash>, String> {
    let raw = GitService::stash_list(&repo_path)?;
    Ok(raw.into_iter().map(|(index, message, branch, timestamp)| Stash {
        index,
        message,
        branch,
        timestamp,
    }).collect())
}

#[tauri::command]
fn stash_apply(repo_path: String, index: usize) -> Result<(), String> {
    GitService::stash_apply(&repo_path, index)
}

#[tauri::command]
fn stash_pop(repo_path: String, index: usize) -> Result<(), String> {
    GitService::stash_pop(&repo_path, index)
}

#[tauri::command]
fn stash_drop(repo_path: String, index: usize) -> Result<(), String> {
    GitService::stash_drop(&repo_path, index)
}

// Merge commands
#[tauri::command]
fn merge_branch(repo_path: String, branch: String, strategy: String) -> Result<String, String> {
    GitService::merge_branch(&repo_path, &branch, &strategy)
}

#[tauri::command]
fn abort_merge(repo_path: String) -> Result<(), String> {
    GitService::abort_merge(&repo_path)
}

#[tauri::command]
fn continue_merge(repo_path: String, message: Option<String>) -> Result<(), String> {
    GitService::continue_merge(&repo_path, message.as_deref())
}

// Conflict commands
#[tauri::command]
fn get_conflicted_files(repo_path: String) -> Result<Vec<String>, String> {
    GitService::get_conflicted_files(&repo_path)
}

#[tauri::command]
fn get_conflict_content(repo_path: String, file_path: String) -> Result<String, String> {
    GitService::get_conflict_content(&repo_path, &file_path)
}

#[tauri::command]
fn resolve_conflict(repo_path: String, file_path: String, content: String) -> Result<(), String> {
    GitService::resolve_conflict(&repo_path, &file_path, &content)
}

#[tauri::command]
fn resolve_conflict_with_side(repo_path: String, file_path: String, side: String) -> Result<(), String> {
    GitService::resolve_conflict_with_side(&repo_path, &file_path, &side)
}

// Undo last commit
#[tauri::command]
fn undo_last_commit(repo_path: String) -> Result<(), String> {
    GitService::undo_last_commit(&repo_path)
}

// Rebase commands
#[tauri::command]
fn rebase_onto(repo_path: String, onto_branch: String) -> Result<String, String> {
    GitService::rebase_onto(&repo_path, &onto_branch)
}

#[tauri::command]
fn rebase_continue(repo_path: String) -> Result<String, String> {
    GitService::rebase_continue(&repo_path)
}

#[tauri::command]
fn rebase_abort(repo_path: String) -> Result<(), String> {
    GitService::rebase_abort(&repo_path)
}

#[tauri::command]
fn cherry_pick_commit(repo_path: String, commit_id: String) -> Result<String, String> {
    GitService::cherry_pick(&repo_path, &commit_id)
}

// Tag commands
#[tauri::command]
fn list_tags(repo_path: String) -> Result<Vec<Tag>, String> {
    let raw = GitService::list_tags(&repo_path)?;
    Ok(raw.into_iter().map(|(name, commit_id, timestamp)| Tag {
        name,
        commit_id,
        timestamp,
    }).collect())
}

#[tauri::command]
fn create_tag(repo_path: String, name: String, message: Option<String>, commit: Option<String>) -> Result<(), String> {
    GitService::create_tag(&repo_path, &name, message.as_deref(), commit.as_deref())
}

#[tauri::command]
fn delete_tag(repo_path: String, name: String) -> Result<(), String> {
    GitService::delete_tag(&repo_path, &name)
}

#[tauri::command]
async fn push_tag(repo_path: String, tag: String, remote: String) -> Result<(), String> {
    GitService::push_tag_async(&repo_path, &tag, &remote).await
}

// Line-level staging
#[tauri::command]
async fn stage_lines(repo_path: String, file_path: String, line_ranges: Vec<(u32, u32)>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || GitService::stage_lines(&repo_path, &file_path, line_ranges))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

// Image diff
#[tauri::command]
fn get_old_file_content(repo_path: String, file_path: String, revision: Option<String>, max_bytes: Option<usize>) -> Result<String, String> {
    let bytes = GitService::get_file_at_revision(&repo_path, &file_path, revision.as_deref().unwrap_or("HEAD"), max_bytes)?;
    Ok(BASE64.encode(&bytes))
}

// GitHub commands
#[tauri::command]
async fn github_get_user(token: String) -> Result<GitHubUser, String> {
    let (login, name, avatar_url) = GitHubClient::get_user(&token).await?;
    Ok(GitHubUser { login, name, avatar_url })
}

/// Build an augmented PATH string that includes common tool install locations.
/// GUI apps on macOS don't inherit the user's shell PATH, so tools like `gh`
/// installed via Homebrew won't be found without this.
fn get_augmented_path() -> String {
    let current_path = std::env::var("PATH").unwrap_or_default();

    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/Users/Shared".to_string());
        let extra_paths = vec![
            format!("{}/bin", home),
            format!("{}/.local/bin", home),
            format!("{}/.cargo/bin", home),
            format!("{}/.opencode/bin", home),
            "/opt/homebrew/bin".to_string(),
            "/opt/homebrew/sbin".to_string(),
            "/usr/local/bin".to_string(),
            "/usr/local/sbin".to_string(),
        ];
        return format!("{}:{}", extra_paths.join(":"), current_path);
    }

    #[cfg(target_os = "linux")]
    {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/home".to_string());
        let extra_paths = vec![
            format!("{}/bin", home),
            format!("{}/.local/bin", home),
            format!("{}/.cargo/bin", home),
            format!("{}/.nvm/versions/node/default/bin", home),
            format!("{}/.opencode/bin", home),
            "/snap/bin".to_string(),
            "/usr/local/bin".to_string(),
        ];
        return format!("{}:{}", extra_paths.join(":"), current_path);
    }

    #[cfg(target_os = "windows")]
    {
        let home = std::env::var("USERPROFILE").unwrap_or_else(|_| "C:\\Users".to_string());
        let extra_paths = vec![
            format!("{}\\.cargo\\bin", home),
            format!("{}\\AppData\\Local\\Programs", home),
            format!("{}\\AppData\\Roaming\\npm", home),
        ];
        return format!("{};{}", extra_paths.join(";"), current_path);
    }

    #[allow(unreachable_code)]
    current_path
}

#[tauri::command]
fn github_get_cli_token() -> Result<String, String> {
    let output = cmd_no_window("gh")
        .args(["auth", "token"])
        .env("PATH", get_augmented_path())
        .output()
        .map_err(|e| format!("Failed to run gh CLI: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if stderr.is_empty() {
            return Err("gh auth token failed".to_string());
        }
        return Err(format!("gh auth token failed: {}", stderr));
    }

    let token = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if token.is_empty() {
        return Err("gh auth token returned empty output".to_string());
    }

    Ok(token)
}

#[tauri::command]
async fn github_list_pull_requests(
    token: String,
    owner: String,
    repo: String,
    state: String,
) -> Result<Vec<PullRequest>, String> {
    let raw = GitHubClient::list_pull_requests(&token, &owner, &repo, &state).await?;
    Ok(raw.into_iter().map(|(number, title, body, state, author, head_ref, base_ref, created_at, updated_at, url, draft)| {
        PullRequest { number, title, body, state, author, head_ref, base_ref, created_at, updated_at, url, draft }
    }).collect())
}

#[tauri::command]
async fn github_create_pull_request(
    token: String,
    owner: String,
    repo: String,
    title: String,
    body: String,
    head: String,
    base: String,
) -> Result<PullRequest, String> {
    let (number, url) = GitHubClient::create_pull_request(&token, &owner, &repo, &title, &body, &head, &base).await?;
    Ok(PullRequest {
        number,
        title,
        body: Some(body),
        state: "open".to_string(),
        author: String::new(),
        head_ref: head,
        base_ref: base,
        created_at: String::new(),
        updated_at: String::new(),
        url,
        draft: false,
    })
}

#[tauri::command]
async fn github_get_pr_checks(
    token: String,
    owner: String,
    repo: String,
    git_ref: String,
) -> Result<Vec<CheckRun>, String> {
    let raw = GitHubClient::get_pr_checks(&token, &owner, &repo, &git_ref).await?;
    Ok(raw.into_iter().map(|(name, status, conclusion, html_url)| {
        CheckRun { name, status, conclusion, html_url }
    }).collect())
}

#[tauri::command]
async fn github_merge_pull_request(
    token: String,
    owner: String,
    repo: String,
    pull_number: u64,
    merge_method: String,
) -> Result<String, String> {
    GitHubClient::merge_pull_request(&token, &owner, &repo, pull_number, &merge_method).await
}

#[tauri::command]
fn github_parse_remote_url(remote_url: String) -> Result<(String, String), String> {
    GitHubClient::parse_remote_url(&remote_url)
}

// Git file watcher commands
/// Resolve the actual .git directory for a repo path.
/// Handles both regular repos (.git is a directory) and worktrees (.git is a file containing "gitdir: <path>").
fn resolve_git_dir(repo_path: &str) -> Result<std::path::PathBuf, String> {
    use std::path::Path;
    let git_path = Path::new(repo_path).join(".git");
    if !git_path.exists() {
        return Err("Not a git repository".to_string());
    }
    if git_path.is_dir() {
        return Ok(git_path);
    }
    // .git is a file (worktree) — parse "gitdir: <path>"
    let content = std::fs::read_to_string(&git_path).map_err(|e| e.to_string())?;
    let gitdir = content
        .trim()
        .strip_prefix("gitdir: ")
        .ok_or_else(|| "Invalid .git file format".to_string())?;
    let resolved = if Path::new(gitdir).is_absolute() {
        std::path::PathBuf::from(gitdir)
    } else {
        Path::new(repo_path).join(gitdir)
    };
    if resolved.exists() {
        Ok(resolved)
    } else {
        Err(format!("Git directory not found: {}", resolved.display()))
    }
}

#[tauri::command]
fn watch_repo(
    repo_path: String,
    app_handle: tauri::AppHandle,
    state: tauri::State<Arc<AppState>>,
) -> Result<(), String> {
    use notify::RecursiveMode;
    use std::sync::mpsc;

    // Check if already watching this repo
    {
        let watchers = state.git_watchers.lock();
        if watchers.contains_key(&repo_path) {
            return Ok(()); // Already watching
        }
    }

    let git_dir = resolve_git_dir(&repo_path)?;

    // Create channels for communication
    let (event_tx, event_rx) = mpsc::channel::<()>();
    let (stop_tx, stop_rx) = mpsc::channel::<()>();

    // Spawn a thread to handle events and emit to frontend
    let repo_path_for_thread = repo_path.clone();
    let app_handle_clone = app_handle.clone();
    thread::spawn(move || {
        loop {
            // Check for stop signal (non-blocking)
            if stop_rx.try_recv().is_ok() {
                break;
            }

            // Wait for events with timeout so we can check stop signal
            match event_rx.recv_timeout(Duration::from_millis(100)) {
                Ok(()) => {
                    // Emit event to frontend (safe on this thread)
                    if let Err(e) = app_handle_clone.emit("git-files-changed", &repo_path_for_thread) {
                        println!("Failed to emit git-files-changed: {:?}", e);
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    });

    // Create a debounced watcher with 500ms delay to batch rapid changes
    let event_tx_clone = event_tx.clone();
    let mut debouncer = new_debouncer(
        Duration::from_millis(500),
        move |result: Result<Vec<notify_debouncer_mini::DebouncedEvent>, notify::Error>| {
            match result {
                Ok(events) => {
                    // Check if any event is relevant
                    let has_changes = events.iter().any(|e| {
                        matches!(e.kind, DebouncedEventKind::Any)
                    });

                    if has_changes {
                        // Send to the event thread (ignore errors if channel closed)
                        let _ = event_tx_clone.send(());
                    }
                }
                Err(e) => {
                    println!("Git watcher error: {:?}", e);
                }
            }
        },
    ).map_err(|e| e.to_string())?;

    // Watch the .git directory (especially index file which changes on most operations)
    // Note: working directory watching is handled by watch_project_files to avoid
    // duplicate recursive watchers that exhaust inotify limits on Linux.
    if let Err(e) = debouncer.watcher().watch(&git_dir, RecursiveMode::Recursive) {
        println!("Warning: failed to watch git directory {:?}: {}. Git status updates may not be live.", git_dir, e);
        return Ok(());
    }

    // Store the watcher
    let git_watcher = GitWatcher {
        _debouncer: debouncer,
        _stop_tx: stop_tx,
    };
    state.git_watchers.lock().insert(repo_path, git_watcher);

    Ok(())
}

#[tauri::command]
fn unwatch_repo(
    repo_path: String,
    state: tauri::State<Arc<AppState>>,
) -> Result<(), String> {
    state.git_watchers.lock().remove(&repo_path);
    Ok(())
}

// Worktree commands
#[tauri::command]
fn list_worktrees(repo_path: String) -> Result<Vec<WorktreeInfo>, String> {
    GitService::list_worktrees(&repo_path)
}

#[tauri::command]
fn create_worktree(
    repo_path: String,
    path: String,
    branch: Option<String>,
    new_branch: Option<String>,
) -> Result<WorktreeInfo, String> {
    GitService::create_worktree(
        &repo_path,
        &path,
        branch.as_deref(),
        new_branch.as_deref(),
    )
}

#[tauri::command]
fn remove_worktree(repo_path: String, worktree_path: String, force: bool) -> Result<(), String> {
    GitService::remove_worktree(&repo_path, &worktree_path, force)
}

#[tauri::command]
fn prune_worktrees(repo_path: String) -> Result<(), String> {
    GitService::prune_worktrees(&repo_path)
}

#[tauri::command]
fn lock_worktree(repo_path: String, worktree_path: String, reason: Option<String>) -> Result<(), String> {
    GitService::lock_worktree(&repo_path, &worktree_path, reason.as_deref())
}

#[tauri::command]
fn unlock_worktree(repo_path: String, worktree_path: String) -> Result<(), String> {
    GitService::unlock_worktree(&repo_path, &worktree_path)
}

// File system watcher commands - watches project files for changes (Issue #8)
#[tauri::command]
fn watch_project_files(
    project_path: String,
    app_handle: tauri::AppHandle,
    state: tauri::State<Arc<AppState>>,
) -> Result<(), String> {
    use notify::RecursiveMode;
    use std::path::Path;
    use std::sync::mpsc;

    let mut watchers = state.file_watchers.lock();
    if let Some(watcher) = watchers.get_mut(&project_path) {
        watcher.users += 1;
        return Ok(());
    }

    let project_dir = Path::new(&project_path);
    if !project_dir.exists() || !project_dir.is_dir() {
        return Err("Project path does not exist or is not a directory".to_string());
    }

    // Create channels for communication
    let (event_tx, event_rx) = mpsc::channel::<()>();
    let (stop_tx, stop_rx) = mpsc::channel::<()>();

    // Spawn a thread to handle events and emit to frontend
    let project_path_for_thread = project_path.clone();
    let app_handle_clone = app_handle.clone();
    thread::spawn(move || {
        loop {
            // Check for stop signal (non-blocking)
            if stop_rx.try_recv().is_ok() {
                break;
            }

            // Wait for events with timeout so we can check stop signal
            match event_rx.recv_timeout(Duration::from_millis(100)) {
                Ok(()) => {
                    // Emit event to frontend
                    if let Err(e) = app_handle_clone.emit("fs-files-changed", &project_path_for_thread) {
                        println!("Failed to emit fs-files-changed: {:?}", e);
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    });

    // Directories to ignore when watching
    let ignore_dirs: std::collections::HashSet<&str> = [
        "node_modules", "target", "__pycache__", "dist", "build", ".git"
    ].iter().cloned().collect();

    // Create a debounced watcher with 500ms delay to batch rapid changes
    let event_tx_clone = event_tx.clone();
    let ignore_dirs_clone = ignore_dirs.clone();
    let mut debouncer = new_debouncer(
        Duration::from_millis(500),
        move |result: Result<Vec<notify_debouncer_mini::DebouncedEvent>, notify::Error>| {
            match result {
                Ok(events) => {
                    // Filter out events in ignored directories
                    let has_relevant_changes = events.iter().any(|e| {
                        if !matches!(e.kind, DebouncedEventKind::Any) {
                            return false;
                        }
                        // Check if path contains any ignored directory
                        let path_str = e.path.to_string_lossy();
                        !ignore_dirs_clone.iter().any(|dir| {
                            path_str.contains(&format!("/{}/", dir)) ||
                            path_str.contains(&format!("\\{}\\", dir)) ||
                            path_str.ends_with(&format!("/{}", dir)) ||
                            path_str.ends_with(&format!("\\{}", dir))
                        })
                    });

                    if has_relevant_changes {
                        let _ = event_tx_clone.send(());
                    }
                }
                Err(e) => {
                    println!("File watcher error: {:?}", e);
                }
            }
        },
    ).map_err(|e| e.to_string())?;

    // Watch the project directory recursively
    if let Err(e) = debouncer.watcher().watch(project_dir, RecursiveMode::Recursive) {
        println!("Warning: failed to watch project directory {:?}: {}. File change detection may not work.", project_dir, e);
        return Ok(());
    }

    // Store the watcher
    let file_watcher = FileWatcher {
        users: 1,
        _debouncer: debouncer,
        _stop_tx: stop_tx,
    };
    watchers.insert(project_path, file_watcher);

    Ok(())
}

#[tauri::command]
fn unwatch_project_files(
    project_path: String,
    state: tauri::State<Arc<AppState>>,
) -> Result<(), String> {
    let mut watchers = state.file_watchers.lock();
    if let Some(watcher) = watchers.get_mut(&project_path) {
        watcher.users -= 1;
        if watcher.users == 0 {
            watchers.remove(&project_path);
        }
    }
    Ok(())
}

// Project commands
#[tauri::command]
fn add_project(project: Project, state: tauri::State<Arc<AppState>>) -> Result<(), String> {
    let db = state.database.lock();
    db.add_project(&project)
}

#[tauri::command]
fn update_workspace(id: String, name: Option<String>, add_folder: Option<ProjectFolder>, remove_folder: Option<String>,
    state: tauri::State<Arc<AppState>>, app: tauri::AppHandle) -> Result<(), String> {
    let db = state.database.lock();
    let mut project = db.get_project(&id)?.ok_or("Workspace no longer exists")?;
    if let Some(name) = name {
        project.name = name;
    }
    let folders = project.folders.get_or_insert_with(Vec::new);
    if folders.is_empty() {
        folders.push(ProjectFolder { id: id.clone(), name: project.name.clone(), path: project.path.clone() });
    }
    if let Some(folder) = add_folder {
        if !std::path::Path::new(&folder.path).is_dir() { return Err("Folder does not exist".into()); }
        if folders.iter().any(|f| f.path == folder.path) { return Err("Folder already in workspace".into()); }
        folders.push(folder);
    }
    if let Some(remove) = remove_folder {
        folders.retain(|f| f.id != remove);
        project.path = folders.first().ok_or("A workspace needs at least one folder")?.path.clone();
    }
    db.update_workspace(&project)?;
    drop(db);
    let _ = app.emit("workspace-updated", &project);
    Ok(())
}

#[tauri::command]
fn remove_project(id: String, state: tauri::State<Arc<AppState>>) -> Result<(), String> {
    let db = state.database.lock();
    db.remove_project(&id)
}

#[tauri::command]
fn get_project(id: String, state: tauri::State<Arc<AppState>>) -> Result<Option<Project>, String> {
    let db = state.database.lock();
    db.get_project(&id)
}

#[tauri::command]
fn get_all_projects(state: tauri::State<Arc<AppState>>) -> Result<Vec<Project>, String> {
    let db = state.database.lock();
    db.get_all_projects()
}

// File system commands
#[tauri::command]
async fn open_folder_dialog() -> Result<Option<String>, String> {
    // Note: In a real implementation, you'd use a file dialog
    // For now, we return None to indicate no folder was selected
    // The actual dialog would be implemented using native APIs or a Tauri plugin
    Ok(None)
}

#[tauri::command]
fn open_in_finder(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn reveal_in_file_manager(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", path))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        // On Linux, open the parent directory since xdg-open doesn't support selecting
        if let Some(parent) = std::path::Path::new(&path).parent() {
            std::process::Command::new("xdg-open")
                .arg(parent)
                .spawn()
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn expand_tilde(path: &str) -> String {
    if path == "~" || path.starts_with("~/") {
        if let Ok(home) = get_home_dir() {
            return format!("{}{}", home, &path[1..]);
        }
    }
    path.to_string()
}

#[tauri::command]
fn open_file_in_editor(
    app: tauri::AppHandle,
    path: String,
    line: Option<u32>,
    column: Option<u32>,
) -> Result<(), String> {
    use std::path::Path;

    let path = expand_tilde(&path);
    let file_path = Path::new(&path);
    if !file_path.exists() {
        return Err(format!("File not found: {}", path));
    }

    if file_path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("pdf")) {
        use tauri_plugin_opener::OpenerExt;
        let absolute = file_path.canonicalize().map_err(|e| e.to_string())?;
        return app.opener()
            .open_path(absolute.to_string_lossy(), None::<&str>)
            .map_err(|e| e.to_string());
    }

    let line_num = line.unwrap_or(1);
    let col_num = column.unwrap_or(1);

    // Try VS Code first (most common code editor with line number support)
    let vscode_result = {
        #[cfg(target_os = "macos")]
        {
            // Try 'code' command first, then fall back to VS Code app bundle
            std::process::Command::new("code")
                .arg("--goto")
                .arg(format!("{}:{}:{}", path, line_num, col_num))
                .spawn()
                .or_else(|_| {
                    std::process::Command::new("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code")
                        .arg("--goto")
                        .arg(format!("{}:{}:{}", path, line_num, col_num))
                        .spawn()
                })
        }
        #[cfg(target_os = "windows")]
        {
            std::process::Command::new("code")
                .arg("--goto")
                .arg(format!("{}:{}:{}", path, line_num, col_num))
                .spawn()
        }
        #[cfg(target_os = "linux")]
        {
            std::process::Command::new("code")
                .arg("--goto")
                .arg(format!("{}:{}:{}", path, line_num, col_num))
                .spawn()
        }
    };

    if vscode_result.is_ok() {
        return Ok(());
    }

    // Try Cursor editor (VS Code fork)
    let cursor_result = std::process::Command::new("cursor")
        .arg("--goto")
        .arg(format!("{}:{}:{}", path, line_num, col_num))
        .spawn();

    if cursor_result.is_ok() {
        return Ok(());
    }

    // Try Zed editor
    let zed_result = {
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("zed")
                .arg(format!("{}:{}", path, line_num))
                .spawn()
        }
        #[cfg(not(target_os = "macos"))]
        {
            std::process::Command::new("zed")
                .arg(format!("{}:{}", path, line_num))
                .spawn()
        }
    };

    if zed_result.is_ok() {
        return Ok(());
    }

    // Fall back to system default application
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        cmd_no_window("cmd")
            .args(["/C", "start", "", &path])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

#[tauri::command]
fn open_in_terminal_editor(path: String, editor: String) -> Result<(), String> {
    use std::path::Path;

    let file_path = Path::new(&path);
    if !file_path.exists() {
        return Err(format!("File not found: {}", path));
    }

    // Escape the path for shell use
    let escaped_path = path.replace("'", "'\\''");

    #[cfg(target_os = "macos")]
    {
        // Use osascript to open a new Terminal window with the editor
        let script = format!(
            r#"tell application "Terminal"
                activate
                do script "{} '{}'"
            end tell"#,
            editor, escaped_path
        );
        std::process::Command::new("osascript")
            .arg("-e")
            .arg(&script)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "windows")]
    {
        // Open a new cmd window with the editor
        cmd_no_window("cmd")
            .args(["/c", "start", "cmd", "/k", &format!("{} \"{}\"", editor, path)])
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "linux")]
    {
        let mut spawned = false;

        // Check $TERMINAL env var first (user preference)
        if let Ok(user_term) = std::env::var("TERMINAL") {
            if std::process::Command::new(&user_term)
                .args(["-e", &format!("{} '{}'", editor, escaped_path)])
                .spawn()
                .is_ok()
            {
                spawned = true;
            }
        }

        if !spawned {
            // Try common terminal emulators
            let terminals = [
                "gnome-terminal", "konsole", "alacritty", "kitty",
                "wezterm", "foot", "xfce4-terminal", "xterm",
            ];

            for term in terminals {
                let result = match term {
                    "gnome-terminal" => std::process::Command::new(term)
                        .args(["--", &editor, &path])
                        .spawn(),
                    "konsole" | "alacritty" => std::process::Command::new(term)
                        .args(["-e", &editor, &path])
                        .spawn(),
                    "kitty" => std::process::Command::new(term)
                        .args(["--", &editor, &path])
                        .spawn(),
                    "wezterm" => std::process::Command::new(term)
                        .args(["start", "--", &editor, &path])
                        .spawn(),
                    "foot" => std::process::Command::new(term)
                        .args(["--", &editor, &path])
                        .spawn(),
                    _ => std::process::Command::new(term)
                        .args(["-e", &format!("{} '{}'", editor, escaped_path)])
                        .spawn(),
                };

                if result.is_ok() {
                    spawned = true;
                    break;
                }
            }
        }

        if !spawned {
            return Err("Could not find a terminal emulator. Set the $TERMINAL environment variable to your preferred terminal.".to_string());
        }
    }

    Ok(())
}

// List directories in a path
#[tauri::command]
fn list_directories(path: String) -> Result<Vec<String>, String> {
    let mut dirs = Vec::new();

    // Add parent directory option
    dirs.push("..".to_string());

    let entries = std::fs::read_dir(&path).map_err(|e| e.to_string())?;

    for entry in entries {
        if let Ok(entry) = entry {
            if let Ok(file_type) = entry.file_type() {
                if file_type.is_dir() {
                    if let Some(name) = entry.file_name().to_str() {
                        // Skip hidden directories
                        if !name.starts_with('.') {
                            dirs.push(name.to_string());
                        }
                    }
                }
            }
        }
    }

    dirs.sort();
    Ok(dirs)
}

// Read shell history
#[tauri::command]
async fn get_shell_history(limit: Option<usize>) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        let limit = limit.unwrap_or(500);

        let mut history_paths: Vec<String> = Vec::new();

        #[cfg(target_os = "windows")]
        {
            if let Ok(appdata) = std::env::var("APPDATA") {
                history_paths.push(format!(
                    "{}\\Microsoft\\Windows\\PowerShell\\PSReadLine\\ConsoleHost_history.txt",
                    appdata
                ));
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            if let Ok(home) = std::env::var("HOME") {
                // Respect $SHELL: if user's shell is bash, try bash first
                let shell = std::env::var("SHELL").unwrap_or_default();
                if shell.ends_with("/zsh") {
                    history_paths.push(format!("{}/.zsh_history", home));
                    history_paths.push(format!("{}/.bash_history", home));
                } else {
                    history_paths.push(format!("{}/.bash_history", home));
                    history_paths.push(format!("{}/.zsh_history", home));
                }
            }
        }

        for history_path in history_paths {
            let path = std::path::Path::new(&history_path);
            if path.exists() {
                let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
                let content = String::from_utf8_lossy(&bytes);
                let mut commands: Vec<String> = content
                    .lines()
                    .filter_map(|line| {
                        let cmd = if line.starts_with(':') {
                            line.splitn(2, ';').nth(1).map(|s| s.to_string())
                        } else {
                            Some(line.to_string())
                        };
                        cmd.filter(|s| !s.trim().is_empty())
                    })
                    .collect();

                let mut seen = std::collections::HashSet::new();
                commands.reverse();
                commands.retain(|cmd| seen.insert(cmd.clone()));
                commands.reverse();

                let start = commands.len().saturating_sub(limit);
                return Ok(commands[start..].to_vec());
            }
        }

        Ok(Vec::new())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

// Per-project shell history entry
#[derive(Debug, Clone, Serialize, Deserialize)]
struct ShellHistoryEntry {
    command: String,
    project_path: String,
    timestamp: i64,
}

// Get the path to Orca's shell history file
fn get_orca_history_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".claude").join("shell_history.json"))
}

// Record a command to project-specific history
#[tauri::command]
async fn record_project_command(command: String, project_path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let command = command.trim().to_string();
        if command.is_empty() {
            return Ok(());
        }

        let history_path = get_orca_history_path().ok_or("Could not determine history path")?;

        if let Some(parent) = history_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }

        let mut entries: Vec<ShellHistoryEntry> = if history_path.exists() {
            let content = std::fs::read_to_string(&history_path).unwrap_or_default();
            serde_json::from_str(&content).unwrap_or_default()
        } else {
            Vec::new()
        };

        let entry = ShellHistoryEntry {
            command: command.clone(),
            project_path: project_path.clone(),
            timestamp: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0),
        };
        entries.push(entry);

        if entries.len() > 5000 {
            entries = entries.split_off(entries.len() - 5000);
        }

        let content = serde_json::to_string(&entries).map_err(|e| e.to_string())?;
        std::fs::write(&history_path, content).map_err(|e| e.to_string())?;

        Ok(())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

// Get project-specific shell history
#[tauri::command]
fn get_project_shell_history(project_path: String, limit: Option<usize>) -> Result<Vec<String>, String> {
    let limit = limit.unwrap_or(500);
    let history_path = get_orca_history_path().ok_or("Could not determine history path")?;

    if !history_path.exists() {
        return Ok(Vec::new());
    }

    let content = std::fs::read_to_string(&history_path).map_err(|e| e.to_string())?;
    let entries: Vec<ShellHistoryEntry> = serde_json::from_str(&content).unwrap_or_default();

    // Filter by project path and extract commands
    let mut commands: Vec<String> = entries
        .into_iter()
        .filter(|e| e.project_path == project_path || e.project_path.starts_with(&format!("{}/", project_path)))
        .map(|e| e.command)
        .collect();

    // Remove duplicates while preserving order (keep last occurrence)
    let mut seen = std::collections::HashSet::new();
    commands.reverse();
    commands.retain(|cmd| seen.insert(cmd.clone()));
    commands.reverse();

    // Return most recent commands (up to limit)
    let start = commands.len().saturating_sub(limit);
    Ok(commands[start..].to_vec())
}

// Helper function to find the full path of a command
fn find_command_path(cmd: &str) -> Option<std::path::PathBuf> {
    // First try the standard which lookup
    if let Ok(path) = which::which(cmd) {
        return Some(path);
    }

    // On macOS, GUI apps don't inherit shell profile paths, so check common locations
    #[cfg(target_os = "macos")]
    {
        use std::path::Path;

        // Get home directory
        if let Some(home) = std::env::var_os("HOME") {
            let home = Path::new(&home);

            // Common installation paths for npm/node-based CLIs
            let common_paths = [
                home.join(".local/bin").join(cmd),
                home.join(".npm-global/bin").join(cmd),
                home.join(".nvm/versions/node").join("current/bin").join(cmd),
                home.join(".opencode/bin").join(cmd),
            ];

            for path in &common_paths {
                if path.exists() {
                    return Some(path.clone());
                }
            }

            // Check nvm versions directory for any installed node version
            let nvm_versions = home.join(".nvm/versions/node");
            if nvm_versions.exists() {
                if let Ok(entries) = std::fs::read_dir(&nvm_versions) {
                    for entry in entries.flatten() {
                        let bin_path = entry.path().join("bin").join(cmd);
                        if bin_path.exists() {
                            return Some(bin_path);
                        }
                    }
                }
            }
        }

        // System-wide paths that might not be in GUI app PATH
        let system_paths = [
            Path::new("/usr/local/bin").join(cmd),
            Path::new("/opt/homebrew/bin").join(cmd),
        ];

        for path in &system_paths {
            if path.exists() {
                return Some(path.clone());
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        use std::path::Path;

        if let Some(home) = std::env::var_os("HOME") {
            let home = Path::new(&home);

            let linux_paths = [
                home.join(".local/bin").join(cmd),
                home.join(".cargo/bin").join(cmd),
                home.join(".npm-global/bin").join(cmd),
                home.join(".opencode/bin").join(cmd),
            ];

            for path in &linux_paths {
                if path.exists() {
                    return Some(path.clone());
                }
            }

            // Check nvm versions directory for any installed node version
            let nvm_versions = home.join(".nvm/versions/node");
            if nvm_versions.exists() {
                if let Ok(entries) = std::fs::read_dir(&nvm_versions) {
                    for entry in entries.flatten() {
                        let bin_path = entry.path().join("bin").join(cmd);
                        if bin_path.exists() {
                            return Some(bin_path);
                        }
                    }
                }
            }
        }

        let linux_system_paths = [
            std::path::Path::new("/snap/bin").join(cmd),
            std::path::Path::new("/usr/local/bin").join(cmd),
        ];

        for path in &linux_system_paths {
            if path.exists() {
                return Some(path.clone());
            }
        }
    }

    None
}

// Helper function to check if a command exists
fn command_exists(cmd: &str) -> bool {
    find_command_path(cmd).is_some()
}

// Assistant commands
#[tauri::command]
fn check_installed_assistants() -> Result<Vec<String>, String> {
    let mut installed = Vec::new();

    // Check for Claude Code
    if command_exists("claude") {
        installed.push("claude".to_string());
    }

    // Check for Antigravity CLI
    if command_exists("agy") {
        installed.push("agy".to_string());
    }

    // Check for OpenAI Codex CLI
    if command_exists("codex") {
        installed.push("codex".to_string());
    }

    // Check for OpenCode CLI
    if command_exists("opencode") {
        installed.push("opencode".to_string());
    }

    // Check for Pi coding agent
    if command_exists("pi") {
        installed.push("pi".to_string());
    }

    // Check for Microsoft Freehand
    if command_exists("freehand") {
        installed.push("freehand".to_string());
    }

    Ok(installed)
}

#[tauri::command]
async fn check_commands_installed(commands: Vec<String>) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        // First try the fast in-process check
        let mut installed: Vec<String> = commands.iter()
            .filter(|cmd| command_exists(cmd))
            .cloned()
            .collect();

        // For any commands not found, scan the augmented PATH directories directly
        let not_found: Vec<&String> = commands.iter()
            .filter(|cmd| !installed.contains(cmd))
            .collect();

        if !not_found.is_empty() {
            let current_path = std::env::var("PATH").unwrap_or_default();
            let mut search_dirs: Vec<String> = Vec::new();

            #[cfg(not(target_os = "windows"))]
            {
                let home = std::env::var("HOME").unwrap_or_else(|_| {
                    #[cfg(target_os = "macos")]
                    { "/Users".to_string() }
                    #[cfg(not(target_os = "macos"))]
                    { "/home".to_string() }
                });

                search_dirs.extend(vec![
                    format!("{}/bin", home),
                    format!("{}/.local/bin", home),
                    format!("{}/.cargo/bin", home),
                    format!("{}/.pyenv/bin", home),
                    format!("{}/.pyenv/shims", home),
                    format!("{}/.nvm/versions/node/default/bin", home),
                    format!("{}/.opencode/bin", home),
                    "/usr/local/bin".to_string(),
                    "/usr/local/sbin".to_string(),
                ]);

                #[cfg(target_os = "macos")]
                {
                    search_dirs.push("/opt/homebrew/bin".to_string());
                    search_dirs.push("/opt/homebrew/sbin".to_string());
                }

                #[cfg(target_os = "linux")]
                {
                    search_dirs.push("/snap/bin".to_string());
                    search_dirs.push(format!("{}/.npm-global/bin", home));
                    if let Ok(nix_profile) = std::env::var("NIX_PROFILE") {
                        search_dirs.push(format!("{}/bin", nix_profile));
                    }
                    search_dirs.push(format!("{}/.nix-profile/bin", home));
                    // Flatpak export paths
                    search_dirs.push("/var/lib/flatpak/exports/bin".to_string());
                    search_dirs.push(format!("{}/.local/share/flatpak/exports/bin", home));
                }

                // Also scan all nvm node version bin dirs
                let nvm_versions = format!("{}/.nvm/versions/node", home);
                if let Ok(entries) = std::fs::read_dir(&nvm_versions) {
                    for entry in entries.flatten() {
                        let bin_dir = entry.path().join("bin");
                        if bin_dir.exists() {
                            search_dirs.push(bin_dir.to_string_lossy().to_string());
                        }
                    }
                }
            }

            #[cfg(target_os = "windows")]
            {
                let home = std::env::var("USERPROFILE").unwrap_or_else(|_| "C:\\Users".to_string());
                search_dirs.extend(vec![
                    format!("{}\\.cargo\\bin", home),
                    format!("{}\\AppData\\Local\\Programs", home),
                    format!("{}\\AppData\\Local\\Microsoft\\WindowsApps", home),
                    format!("{}\\AppData\\Roaming\\npm", home),
                    format!("{}\\.local\\bin", home),
                ]);
            }

            #[cfg(target_os = "windows")]
            let path_separator = ';';
            #[cfg(not(target_os = "windows"))]
            let path_separator = ':';

            for dir in current_path.split(path_separator) {
                if !dir.is_empty() && !search_dirs.contains(&dir.to_string()) {
                    search_dirs.push(dir.to_string());
                }
            }

            for cmd in &not_found {
                let mut found = false;
                for dir in &search_dirs {
                    #[cfg(target_os = "windows")]
                    {
                        let extensions = ["", ".exe", ".cmd", ".bat", ".ps1"];
                        for ext in &extensions {
                            let candidate = std::path::Path::new(dir).join(format!("{}{}", cmd, ext));
                            if candidate.exists() {
                                installed.push((*cmd).clone());
                                found = true;
                                break;
                            }
                        }
                    }
                    #[cfg(not(target_os = "windows"))]
                    {
                        let candidate = std::path::Path::new(dir).join(cmd.as_str());
                        if candidate.exists() {
                            installed.push((*cmd).clone());
                            found = true;
                        }
                    }
                    if found { break; }
                }
            }

            // Last resort: try shell for anything still missing
            let still_not_found: Vec<&&String> = not_found.iter()
                .filter(|cmd| !installed.contains(cmd))
                .collect();

            if !still_not_found.is_empty() {
                #[cfg(target_os = "windows")]
                {
                    for cmd in &still_not_found {
                        let output = cmd_no_window("cmd.exe")
                            .args(["/C", &format!("where {}", cmd)])
                            .stdin(std::process::Stdio::null())
                            .output();
                        if let Ok(output) = output {
                            if output.status.success() {
                                installed.push((**cmd).clone());
                            }
                        }
                    }
                }
                #[cfg(not(target_os = "windows"))]
                {
                    // Use a login shell (no -i to avoid sourcing .bashrc which can hang)
                    let shell_path = std::env::var("SHELL").unwrap_or_else(|_| {
                        #[cfg(target_os = "macos")]
                        { "/bin/zsh".to_string() }
                        #[cfg(not(target_os = "macos"))]
                        { "/bin/bash".to_string() }
                    });
                    for cmd in &still_not_found {
                        use std::time::Instant;
                        let start = Instant::now();
                        let child = std::process::Command::new(&shell_path)
                            .args(["-l", "-c", &format!("command -v {}", cmd)])
                            .stdin(std::process::Stdio::null())
                            .stdout(std::process::Stdio::piped())
                            .stderr(std::process::Stdio::null())
                            .spawn();
                        if let Ok(child) = child {
                            // 5 second timeout per command
                            let output = child.wait_with_output();
                            if start.elapsed() < Duration::from_secs(5) {
                                if let Ok(output) = output {
                                    if output.status.success() {
                                        installed.push((**cmd).clone());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        Ok(installed)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
fn install_assistant(command: String) -> Result<String, String> {
    let install_cmd = match command.as_str() {
        "claude" => {
            if cfg!(target_os = "windows") {
                "irm https://claude.ai/install.ps1 | iex"
            } else {
                "curl -fsSL https://claude.ai/install.sh | bash"
            }
        }
        "agy" => {
            if cfg!(target_os = "windows") {
                "irm https://antigravity.google/cli/install.ps1 | iex"
            } else {
                "curl -fsSL https://antigravity.google/cli/install.sh | bash"
            }
        }
        "codex" => "npm install -g @openai/codex",
        "opencode" => "curl -fsSL https://opencode.ai/install | bash",
        "pi" => "npm install -g @mariozechner/pi-coding-agent",
        "freehand" => {
            if cfg!(target_os = "windows") {
                "pip install freehand-ai"
            } else {
                "curl -LsSf https://raw.githubusercontent.com/microsoft/FreeHand/main/install.sh | sh"
            }
        }
        _ => return Err(format!("Unknown assistant: {}", command)),
    };

    // Return the install command for the user to run in terminal
    Ok(install_cmd.to_string())
}

// AI commands using Groq
#[derive(Debug, Clone, Serialize, Deserialize)]
struct AiMessage {
    role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_calls: Option<Vec<ToolCall>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
}

impl AiMessage {
    fn user(content: &str) -> Self {
        Self { role: "user".into(), content: Some(content.into()), tool_calls: None, tool_call_id: None, name: None }
    }
    fn system(content: &str) -> Self {
        Self { role: "system".into(), content: Some(content.into()), tool_calls: None, tool_call_id: None, name: None }
    }
    fn tool_result(tool_call_id: &str, name: &str, content: &str) -> Self {
        Self { role: "tool".into(), content: Some(content.into()), tool_calls: None, tool_call_id: Some(tool_call_id.into()), name: Some(name.into()) }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ToolCall {
    id: String,
    #[serde(rename = "type")]
    call_type: String,
    function: ToolCallFunction,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ToolCallFunction {
    name: String,
    arguments: String,
}

#[derive(Debug, Clone, Serialize)]
struct Tool {
    #[serde(rename = "type")]
    tool_type: String,
    function: ToolFunction,
}

#[derive(Debug, Clone, Serialize)]
struct ToolFunction {
    name: String,
    description: String,
    parameters: serde_json::Value,
}

#[derive(Debug, Serialize)]
struct AiRequest {
    model: String,
    messages: Vec<AiMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_completion_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tools: Option<Vec<Tool>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_choice: Option<String>,
}

#[derive(Debug, Deserialize)]
struct AiChoice {
    message: AiMessage,
    finish_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct AiResponse {
    choices: Vec<AiChoice>,
}

// --- Claude (Anthropic) API types ---

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ClaudeMessage {
    role: String,
    content: ClaudeContent,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
enum ClaudeContent {
    Text(String),
    Blocks(Vec<ClaudeContentBlock>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
enum ClaudeContentBlock {
    #[serde(rename = "text")]
    Text { text: String },
    #[serde(rename = "thinking")]
    Thinking { thinking: String, signature: String },
    #[serde(rename = "tool_use")]
    ToolUse {
        id: String,
        name: String,
        input: serde_json::Value,
    },
    #[serde(rename = "tool_result")]
    ToolResult {
        tool_use_id: String,
        content: String,
    },
}

#[derive(Debug, Serialize)]
struct ClaudeRequest {
    model: String,
    max_tokens: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    system: Option<String>,
    messages: Vec<ClaudeMessage>,
    // Current Claude models 400 on non-default temperature; effort is the speed/cost knob
    output_config: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    tools: Option<Vec<ClaudeTool>>,
}

#[derive(Debug, Clone, Serialize)]
struct ClaudeTool {
    name: String,
    description: String,
    input_schema: serde_json::Value,
}

#[derive(Debug, Deserialize)]
struct ClaudeResponse {
    content: Vec<ClaudeResponseBlock>,
    stop_reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type")]
enum ClaudeResponseBlock {
    #[serde(rename = "text")]
    Text { text: String },
    // Thinking is on by default on current models; must be passed back unchanged in tool loops
    #[serde(rename = "thinking")]
    Thinking { thinking: String, signature: String },
    #[serde(rename = "tool_use")]
    ToolUse {
        id: String,
        name: String,
        input: serde_json::Value,
    },
    #[serde(other)]
    Other,
}

// --- Provider configuration ---

struct ProviderConfig {
    endpoint: String,
    commit_model: String,
    nlt_model: String,
    is_claude: bool,
    use_max_completion_tokens: bool,
    supports_temperature: bool,
    commit_max_tokens: u32,
    nlt_max_tokens: u32,
}

fn get_provider_config(provider: &str) -> ProviderConfig {
    match provider {
        "openai" => ProviderConfig {
            endpoint: "https://api.openai.com/v1/chat/completions".into(),
            commit_model: "gpt-6-luna".into(),
            nlt_model: "gpt-6.2-sol".into(),
            is_claude: false,
            use_max_completion_tokens: true,
            supports_temperature: false,
            commit_max_tokens: 2048,  // reasoning models need headroom for thinking
            nlt_max_tokens: 4096,
        },
        "claude" => ProviderConfig {
            endpoint: "https://api.anthropic.com/v1/messages".into(),
            commit_model: "claude-haiku-5-5".into(),
            nlt_model: "claude-sonnet-5-5".into(),
            is_claude: true,
            use_max_completion_tokens: false,
            supports_temperature: false,
            commit_max_tokens: 2048,  // thinking is always on and counts against the limit
            nlt_max_tokens: 4096,
        },
        _ => ProviderConfig { // "groq" default
            endpoint: "https://api.groq.com/openai/v1/chat/completions".into(),
            commit_model: "openai/gpt-oss-20b".into(),
            nlt_model: "openai/gpt-oss-120b".into(),
            is_claude: false,
            use_max_completion_tokens: false,
            supports_temperature: true,
            commit_max_tokens: 2048,  // gpt-oss reasons; thinking counts against the limit
            nlt_max_tokens: 4096,
        },
    }
}

/// Send a simple (non-tool) request to Claude and return the text response.
async fn claude_simple_request(
    client: &reqwest::Client,
    api_key: &str,
    model: &str,
    endpoint: &str,
    system: Option<&str>,
    user_message: &str,
    max_tokens: u32,
) -> Result<String, String> {
    let request = ClaudeRequest {
        model: model.to_string(),
        max_tokens,
        system: system.map(|s| s.to_string()),
        messages: vec![ClaudeMessage {
            role: "user".into(),
            content: ClaudeContent::Text(user_message.into()),
        }],
        output_config: serde_json::json!({ "effort": "low" }),
        tools: None,
    };

    let response = client
        .post(endpoint)
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .header("Content-Type", "application/json")
        .json(&request)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !response.status().is_success() {
        let error_text = response.text().await.unwrap_or_default();
        return Err(format!("Claude API error: {}", error_text));
    }

    let claude_response: ClaudeResponse = response.json().await.map_err(|e| e.to_string())?;

    // Extract text from response blocks
    for block in &claude_response.content {
        if let ClaudeResponseBlock::Text { text } = block {
            return Ok(text.clone());
        }
    }
    Err("No text response from Claude".to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CommitSuggestion {
    subject: String,
    description: String,
}

static COMMIT_MSG_CACHE: std::sync::OnceLock<Mutex<HashMap<u64, CommitSuggestion>>> =
    std::sync::OnceLock::new();
static COMMIT_MSG_INFLIGHT: std::sync::OnceLock<
    Mutex<HashMap<u64, tokio::sync::broadcast::Sender<Result<CommitSuggestion, String>>>>,
> = std::sync::OnceLock::new();

fn commit_msg_cache() -> &'static Mutex<HashMap<u64, CommitSuggestion>> {
    COMMIT_MSG_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn commit_msg_inflight(
) -> &'static Mutex<HashMap<u64, tokio::sync::broadcast::Sender<Result<CommitSuggestion, String>>>> {
    COMMIT_MSG_INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct NltResponse {
    command: String,
    explanation: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct NltProgressEvent {
    request_id: String,
    status: String,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_name: Option<String>,
    iteration: usize,
}

// Portal commands
#[tauri::command]
fn keep_portal_window(window: tauri::Window, state: tauri::State<'_, Arc<AppState>>) -> bool {
    window.label() == "main" && *state.portal_enabled.lock()
}

#[tauri::command]
fn set_portal_enabled(enabled: bool, state: tauri::State<Arc<AppState>>) {
    *state.portal_enabled.lock() = enabled;
}

#[tauri::command]
fn get_portal_config(state: tauri::State<Arc<AppState>>) -> Result<database::PortalConfig, String> {
    let db = state.database.lock();
    db.get_portal_config()
}

fn start_portal(app: &tauri::AppHandle, state: &Arc<AppState>, port: u16) {
    let mut slot = state.portal.lock();
    if slot.is_none() {
        *slot = Some(Portal::new(app.clone()));
    }
    if let Some(portal) = slot.as_ref() {
        portal.start(state.clone(), port);
    }
}

fn update_portal_config(
    state: &AppState,
    change: impl FnOnce(&mut database::PortalConfig),
) -> Result<database::PortalConfig, String> {
    let db = state.database.lock();
    let mut config = db.get_portal_config()?;
    change(&mut config);
    db.set_portal_config(&config)?;
    Ok(config)
}

#[tauri::command]
fn portal_enable(app: tauri::AppHandle, state: tauri::State<Arc<AppState>>) -> Result<(), String> {
    let config = update_portal_config(&state, |c| c.is_enabled = true)?;
    *state.portal_enabled.lock() = true;
    start_portal(&app, &state, config.port);
    log::info!("[Portal] Portal enabled");
    Ok(())
}

#[tauri::command]
fn portal_disable(state: tauri::State<Arc<AppState>>) -> Result<(), String> {
    update_portal_config(&state, |c| c.is_enabled = false)?;
    *state.portal_enabled.lock() = false;
    if let Some(portal) = state.portal.lock().as_ref() {
        portal.stop();
    }
    log::info!("[Portal] Portal disabled");
    Ok(())
}

/// A new passphrase unlinks every phone: their tokens were issued under the old one.
#[tauri::command]
fn portal_regenerate_pairing(state: tauri::State<Arc<AppState>>) -> Result<database::PortalConfig, String> {
    let config = update_portal_config(&state, |c| {
        c.pairing_code = database::generate_pairing_code();
        c.pairing_passphrase = database::generate_passphrase();
        c.linked_devices.clear();
    })?;
    if let Some(portal) = state.portal.lock().as_ref() {
        portal.drop_all_devices();
    }
    Ok(config)
}

#[tauri::command]
fn portal_remove_device(device_id: String, state: tauri::State<Arc<AppState>>) -> Result<Vec<database::LinkedDevice>, String> {
    let config = update_portal_config(&state, |c| c.linked_devices.retain(|d| d.id != device_id))?;
    if let Some(portal) = state.portal.lock().as_ref() {
        portal.drop_device(&device_id);
    }
    Ok(config.linked_devices)
}

#[tauri::command]
fn portal_set_device_name(name: String, state: tauri::State<Arc<AppState>>) -> Result<(), String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("Device name cannot be empty".to_string());
    }
    update_portal_config(&state, |c| c.device_name = name)?;
    Ok(())
}

#[tauri::command]
fn portal_set_port(port: u16, app: tauri::AppHandle, state: tauri::State<Arc<AppState>>) -> Result<(), String> {
    if port < 1024 {
        return Err("Pick a port of 1024 or above".to_string());
    }
    let config = update_portal_config(&state, |c| c.port = port)?;
    if config.is_enabled {
        start_portal(&app, &state, port);
    }
    Ok(())
}

#[tauri::command]
async fn portal_get_status(state: tauri::State<'_, Arc<AppState>>) -> Result<serde_json::Value, String> {
    let (is_listening, connected_clients, connected_device_ids) = state.portal.lock().as_ref()
        .map(|p| (p.is_listening(), p.connected_clients(), p.connected_device_ids()))
        .unwrap_or((false, 0, Vec::new()));
    let config = {
        let db = state.database.lock();
        db.get_portal_config()?
    };
    // Asking the Tailscale CLI can take a moment; keep it off the main thread.
    let (tailscale_ip, tailscale_name) = tokio::task::spawn_blocking(|| {
        (portal::tailscale_ip().map(|ip| ip.to_string()), portal::tailscale_dns_name())
    })
    .await
    .unwrap_or((None, None));

    Ok(serde_json::json!({
        "isEnabled": config.is_enabled,
        "isListening": is_listening,
        "connectedClients": connected_clients,
        "connectedDeviceIds": connected_device_ids,
        "port": config.port,
        "tailscaleIp": tailscale_ip,
        "tailscaleName": tailscale_name,
        "deviceId": config.device_id,
        "deviceName": config.device_name,
        "pairingCode": config.pairing_code,
        "pairingPassphrase": config.pairing_passphrase,
        "linkedDevices": config.linked_devices,
    }))
}

#[tauri::command]
fn portal_send_message(message: serde_json::Value, state: tauri::State<Arc<AppState>>) -> Result<(), String> {
    if let Some(portal) = state.portal.lock().as_ref() {
        portal.send_message(&message);
        Ok(())
    } else {
        Err("Portal is not running".to_string())
    }
}

/// The desktop theme, so phones set to follow it can match.
#[tauri::command]
fn portal_set_theme(theme: serde_json::Value, state: tauri::State<Arc<AppState>>) {
    // Lock order everywhere is portal -> (database | terminals); broadcast_status
    // takes those itself, so only the portal lock is held here.
    if let Some(portal) = state.portal.lock().as_ref() {
        portal.set_theme(theme);
        portal.broadcast_status(&state);
    }
}

/// Forward a terminal the phone just spawned to the phone that spawned it.
#[tauri::command]
async fn portal_register_mobile_terminal(
    terminal_id: String,
    client_id: Option<u64>,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    let info = {
        let portal = state.portal.lock();
        let portal = portal.as_ref().ok_or("Portal is not running")?;
        let terminals = state.terminals.lock();
        let terminal = terminals.get(&terminal_id).ok_or("Terminal exited")?;
        portal.watch_terminal(&terminal_id, client_id, Some(&terminal.output_buffer));
        terminal.info.clone()
    };

    // A phone can start a session even when the desktop is on the home screen.
    let project = {
        let db = state.database.lock();
        match info.project_id {
            Some(id) => db.get_project(&id)?,
            None => db.get_all_projects()?.into_iter().find(|p| p.path == info.cwd),
        }
    };
    if let Some(project) = project {
        let path = format!("/project/{}", project.id);
        let windows = app.webview_windows();
        if windows.values().any(|w| w.url().is_ok_and(|url| url.path() == path)) {
            return Ok(());
        }
        let mut config = app.config().app.windows[0].clone();
        config.label = format!("project-{}", project.id);
        if let Some(previous) = windows.get(&config.label) {
            // A newly-created window may still be loading its project.
            if previous.url().is_ok_and(|url| url.scheme() == "about") {
                return Ok(());
            }
            // That window has since navigated to a different project.
            config.label = format!("orca-{}", terminal_id);
        }
        config.url = tauri::WebviewUrl::App(path.trim_start_matches('/').into());
        config.title = project.name;
        tauri::WebviewWindowBuilder::from_config(&app, &config)
            .and_then(|w| w.build()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

// AI Shell types
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectContext {
    #[serde(rename = "projectType")]
    pub project_type: String,
    #[serde(rename = "packageManager")]
    pub package_manager: Option<String>,
    pub scripts: Option<Vec<String>>,
    #[serde(rename = "hasDocker")]
    pub has_docker: bool,
    #[serde(rename = "hasMakefile")]
    pub has_makefile: bool,
    /// Config file snippets for AI to analyze (package.json, pyproject.toml, Cargo.toml, etc.)
    #[serde(rename = "configSnippet")]
    pub config_snippet: Option<String>,
    /// List of config files found in the project
    #[serde(rename = "configFiles")]
    pub config_files: Vec<String>,
    /// Top-level folder structure
    #[serde(rename = "folderStructure")]
    pub folder_structure: Option<String>,
}

#[tauri::command]
async fn generate_commit_message(
    diffs: Vec<FileDiff>,
    api_key: String,
    provider: Option<String>,
    model: Option<String>,
    force_refresh: Option<bool>,
) -> Result<CommitSuggestion, String> {
    if api_key.is_empty() {
        return Err("No API key provided".to_string());
    }

    let force = force_refresh.unwrap_or(false);
    let provider_str = provider.as_deref().unwrap_or("groq");
    let mut config = get_provider_config(provider_str);
    if let Some(m) = model {
        if !m.is_empty() {
            config.commit_model = m.clone();
            config.nlt_model = m;
        }
    }

    // Metadata/config files that should be summarized briefly
    let metadata_patterns = [
        "package.json", "package-lock.json", "Cargo.toml", "Cargo.lock",
        "yarn.lock", "pnpm-lock.yaml", "composer.lock", "Gemfile.lock",
        "poetry.lock", "go.sum", "pubspec.lock", ".version", "version.txt",
        "VERSION", "tauri.conf.json", "app.json",
    ];

    let is_metadata_file = |path: &str| -> bool {
        let filename = path.rsplit('/').next().unwrap_or(path);
        metadata_patterns.iter().any(|p| filename == *p || filename.ends_with(".lock"))
    };

    // Separate diffs into code changes and metadata changes (sorted by path so
    // desktop and mobile produce the exact same cache key for identical changes).
    let mut code_diffs: Vec<&FileDiff> = Vec::new();
    let mut metadata_diffs: Vec<&FileDiff> = Vec::new();

    for diff in &diffs {
        if is_metadata_file(&diff.path) {
            metadata_diffs.push(diff);
        } else {
            code_diffs.push(diff);
        }
    }
    code_diffs.sort_by(|a, b| a.path.cmp(&b.path));
    metadata_diffs.sort_by(|a, b| a.path.cmp(&b.path));

    // Build summary - prioritize code changes
    let mut changes_summary = String::new();

    // First, add code changes with full diffs (up to a limit per file)
    for diff in &code_diffs {
        changes_summary.push_str(&format!("## {} ({})\n", diff.path, diff.status));
        let mut file_lines = 0;
        for hunk in &diff.hunks {
            for line in &hunk.lines {
                if line.line_type == "addition" || line.line_type == "deletion" {
                    let prefix = if line.line_type == "addition" { "+" } else { "-" };
                    changes_summary.push_str(&format!("{}{}\n", prefix, line.content));
                    file_lines += 1;
                    // Limit lines per file to ensure we see all files
                    if file_lines > 50 {
                        changes_summary.push_str("  ... (more changes in this file)\n");
                        break;
                    }
                }
            }
            if file_lines > 50 { break; }
        }
        changes_summary.push('\n');

        // Stop if we're getting too long, but ensure we list remaining files
        if changes_summary.len() > 3000 {
            break;
        }
    }

    // Then summarize metadata files briefly (just list them with key changes)
    if !metadata_diffs.is_empty() {
        changes_summary.push_str("## Metadata/Config changes:\n");
        for diff in &metadata_diffs {
            changes_summary.push_str(&format!("- {} ({})", diff.path, diff.status));
            // For version bumps, try to extract the version change
            if diff.path.contains("package.json") || diff.path.contains("Cargo.toml") || diff.path.contains("tauri.conf") {
                for hunk in &diff.hunks {
                    for line in &hunk.lines {
                        if (line.content.contains("version") || line.content.contains("\"version\""))
                            && (line.line_type == "addition" || line.line_type == "deletion") {
                            let prefix = if line.line_type == "addition" { "+" } else { "-" };
                            changes_summary.push_str(&format!("\n  {}{}", prefix, line.content.trim()));
                        }
                    }
                }
            }
            changes_summary.push('\n');
        }
    }

    // Truncate if still too long
    if changes_summary.len() > 5000 {
        changes_summary = changes_summary[..5000].to_string();
        changes_summary.push_str("\n... (truncated)");
    }

    // Share generated messages across desktop and mobile (and coalesce simultaneous
    // requests) so viewing the same diff on both devices only makes one AI API call.
    let cache_key = {
        use std::collections::hash_map::DefaultHasher;
        use std::hash::{Hash, Hasher};
        let mut hasher = DefaultHasher::new();
        provider_str.hash(&mut hasher);
        config.commit_model.hash(&mut hasher);
        changes_summary.hash(&mut hasher);
        hasher.finish()
    };

    if !force {
        if let Some(cached) = commit_msg_cache().lock().get(&cache_key).cloned() {
            return Ok(cached);
        }
        let existing_rx = commit_msg_inflight()
            .lock()
            .get(&cache_key)
            .map(|tx| tx.subscribe());
        if let Some(mut rx) = existing_rx {
            if let Ok(result) = rx.recv().await {
                return result;
            }
            if let Some(cached) = commit_msg_cache().lock().get(&cache_key).cloned() {
                return Ok(cached);
            }
        }
    }

    let (inflight_tx, _) = tokio::sync::broadcast::channel(4);
    commit_msg_inflight()
        .lock()
        .insert(cache_key, inflight_tx.clone());

    let prompt = format!(
        r#"Analyze these git changes and generate a commit message.

IMPORTANT: Focus on the actual CODE changes, not just version bumps or lock file updates. If there are both code changes and version/metadata changes, the commit message should describe what the code does, not just "bump version".

Changes:
{}

Respond with JSON only, no markdown:
{{"subject": "short imperative subject line (max 50 chars)", "description": "optional longer description explaining why (can be empty string)"}}

Examples of good subjects: "Add user authentication", "Fix null pointer in parser", "Refactor database queries"
Bad subjects: "Update package.json", "Bump version", "Update dependencies"
Keep the description brief or empty if the subject is self-explanatory."#,
        changes_summary
    );

    let generation_result: Result<CommitSuggestion, String> = async {
        let client = http_client();

        let content = if config.is_claude {
            claude_simple_request(
                &client, &api_key, &config.commit_model, &config.endpoint,
                None, &prompt, config.commit_max_tokens,
            ).await?
        } else {
            // OpenAI-compatible path (Groq, OpenAI)
            let request = AiRequest {
                model: config.commit_model.clone(),
                messages: vec![AiMessage::user(&prompt)],
                temperature: if config.supports_temperature { Some(0.3) } else { None },
                max_tokens: if config.use_max_completion_tokens { None } else { Some(config.commit_max_tokens) },
                max_completion_tokens: if config.use_max_completion_tokens { Some(config.commit_max_tokens) } else { None },
                tools: None,
                tool_choice: None,
            };

            let response = client
                .post(&config.endpoint)
                .header("Authorization", format!("Bearer {}", api_key))
                .header("Content-Type", "application/json")
                .json(&request)
                .send()
                .await
                .map_err(|e| e.to_string())?;

            if !response.status().is_success() {
                let error_text = response.text().await.unwrap_or_default();
                return Err(format!("API error: {}", error_text));
            }

            let ai_response: AiResponse = response.json().await.map_err(|e| e.to_string())?;

            ai_response.choices.first()
                .and_then(|c| c.message.content.clone())
                .ok_or_else(|| "No response from AI".to_string())?
        };

        // Strip markdown code fences if present (e.g., ```json ... ```)
        let json_content = content
            .trim()
            .strip_prefix("```json")
            .or_else(|| content.trim().strip_prefix("```"))
            .unwrap_or(content.trim())
            .trim()
            .strip_suffix("```")
            .unwrap_or(content.trim())
            .trim();

        // Parse the JSON response
        let suggestion: CommitSuggestion = serde_json::from_str(json_content)
            .map_err(|e| format!("Failed to parse AI response: {} - Content: {}", e, json_content))?;
        Ok(suggestion)
    }
    .await;

    if let Ok(ref suggestion) = generation_result {
        let mut cache = commit_msg_cache().lock();
        if cache.len() >= 64 {
            cache.clear();
        }
        cache.insert(cache_key, suggestion.clone());
    }
    commit_msg_inflight().lock().remove(&cache_key);
    let _ = inflight_tx.send(generation_result.clone());

    generation_result
}

#[tauri::command]
fn test_ai_connection(
    _provider: String,
    _api_key: String,
    _model: String,
    _endpoint: Option<String>,
) -> Result<(), String> {
    Ok(())
}

// Helper function to detect project context from filesystem
fn detect_project_context(path: &std::path::Path) -> ProjectContext {
    use std::fs;

    let mut snippets: Vec<String> = Vec::new();
    let mut config_files: Vec<String> = Vec::new();

    // Read common config files if they exist (just include their content)
    let files_to_check = [
        ("package.json", 100),
        ("Cargo.toml", 50),
        ("pyproject.toml", 60),
        ("go.mod", 30),
        ("Makefile", 40),
        ("CMakeLists.txt", 40),
    ];

    for (filename, max_lines) in files_to_check {
        let file_path = path.join(filename);
        if file_path.exists() {
            config_files.push(filename.to_string());
            if let Ok(content) = fs::read_to_string(&file_path) {
                let snippet: String = content.lines().take(max_lines).collect::<Vec<_>>().join("\n");
                snippets.push(format!("=== {} ===\n{}", filename, snippet));
            }
        }
    }

    // Check src-tauri for tauri.conf.json
    let tauri_conf_path = path.join("src-tauri/tauri.conf.json");
    if tauri_conf_path.exists() {
        config_files.push("src-tauri/tauri.conf.json".to_string());
        if let Ok(content) = fs::read_to_string(&tauri_conf_path) {
            let snippet: String = content.lines().take(30).collect::<Vec<_>>().join("\n");
            snippets.push(format!("=== src-tauri/tauri.conf.json ===\n{}", snippet));
        }
    }

    let config_snippet = if snippets.is_empty() { None } else { Some(snippets.join("\n\n")) };

    // Get top-level folder structure
    let folder_structure = if let Ok(entries) = fs::read_dir(path) {
        let mut items: Vec<String> = Vec::new();

        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            if entry.path().is_dir() {
                items.push(format!("{}/", name));
            } else {
                items.push(name);
            }
        }

        items.sort();
        if items.is_empty() { None } else { Some(items.join("\n")) }
    } else {
        None
    };

    ProjectContext {
        project_type: "unknown".to_string(),
        package_manager: None,
        scripts: None,
        has_docker: path.join("Dockerfile").exists(),
        has_makefile: path.join("Makefile").exists(),
        config_snippet,
        config_files,
        folder_structure,
    }
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    let resolved = expand_tilde(&path);
    std::fs::read_to_string(&resolved)
        .map_err(|e| format!("Failed to read file: {}", e))
}

#[derive(Debug, Clone, Serialize)]
struct Base64File {
    mime: String,
    base64: String,
    size: usize,
}

#[tauri::command]
fn read_file_base64(path: String) -> Result<Base64File, String> {
    const MAX_BYTES: u64 = 15 * 1024 * 1024;
    let resolved = expand_tilde(&path);
    let meta = std::fs::metadata(&resolved).map_err(|e| format!("Failed to stat file: {}", e))?;
    if !meta.is_file() {
        return Err("Path is not a file".to_string());
    }
    if meta.len() > MAX_BYTES {
        return Err(format!("File is too large ({:.1} MB)", meta.len() as f64 / (1024.0 * 1024.0)));
    }
    let bytes = std::fs::read(&resolved).map_err(|e| format!("Failed to read file: {}", e))?;
    let ext = std::path::Path::new(&resolved)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
    .to_string();
    Ok(Base64File {
        mime,
        size: bytes.len(),
        base64: BASE64.encode(&bytes),
    })
}

#[tauri::command]
fn create_empty_file(path: String) -> Result<(), String> {
    std::fs::File::create_new(path).map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
fn write_text_file(path: String, content: String) -> Result<(), String> {
    std::fs::write(&path, &content)
        .map_err(|e| format!("Failed to write file: {}", e))
}

#[tauri::command]
fn create_directory(path: String) -> Result<(), String> {
    std::fs::create_dir_all(&path)
        .map_err(|e| format!("Failed to create directory: {}", e))
}

// Project file commands for .orca files (Issue #6)
#[tauri::command]
fn save_project_file(path: String, data: ProjectFileData, create_new: Option<bool>) -> Result<(), String> {
    let json = serde_json::to_string_pretty(&data)
        .map_err(|e| format!("Failed to serialize project: {}", e))?;
    if create_new == Some(true) {
        return std::fs::File::create_new(&path).and_then(|mut file| file.write_all(json.as_bytes()))
            .map_err(|e| format!("Failed to save project: {e}"));
    }
    std::fs::write(&path, &json)
        .map_err(|e| format!("Failed to write project file: {}", e))
}

#[tauri::command]
fn load_project_file(path: String) -> Result<ProjectFileData, String> {
    let content = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read project file: {}", e))?;
    serde_json::from_str(&content)
        .map_err(|e| format!("Failed to parse project file: {}", e))
}

#[tauri::command]
fn scan_project_context(cwd: String, _force_refresh: Option<bool>) -> Result<ProjectContext, String> {
    use std::path::Path;

    let path = Path::new(&cwd);
    let context = detect_project_context(path);

    Ok(context)
}

// --- NLT Tool Calling Helpers ---

/// Resolve a relative path against cwd and validate it doesn't escape the project root.
fn resolve_and_validate_path(cwd: &str, rel_path: &str) -> Result<PathBuf, String> {
    let base = PathBuf::from(cwd).canonicalize().map_err(|e| format!("Invalid cwd: {}", e))?;
    let resolved = base.join(rel_path).canonicalize()
        .map_err(|e| format!("Path not found: {} ({})", rel_path, e))?;
    if !resolved.starts_with(&base) {
        return Err(format!("Access denied: path '{}' is outside the project directory", rel_path));
    }
    Ok(resolved)
}

/// Flat directory listing suitable for LLM consumption.
fn list_directory_flat(path: &std::path::Path, max_depth: usize) -> Result<String, String> {
    use std::fs;
    let mut lines = Vec::new();
    let skip_dirs = ["node_modules", "target", "__pycache__", "dist", "build", ".git", ".next", "vendor"];

    fn walk(dir: &std::path::Path, base: &std::path::Path, depth: usize, max_depth: usize, skip: &[&str], out: &mut Vec<String>) {
        if depth > max_depth { return; }
        let entries = match fs::read_dir(dir) {
            Ok(e) => e,
            Err(_) => return,
        };
        let mut items: Vec<_> = entries.filter_map(|e| e.ok()).collect();
        items.sort_by_key(|e| e.file_name());
        for entry in items {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') && name != ".env.example" { continue; }
            if skip.iter().any(|s| *s == name) { continue; }
            let rel = entry.path().strip_prefix(base).map(|p| p.to_string_lossy().to_string()).unwrap_or(name.clone());
            let is_dir = entry.path().is_dir();
            let prefix = "  ".repeat(depth);
            if is_dir {
                out.push(format!("{}{}/", prefix, rel.rsplit('/').next().unwrap_or(&rel)));
                walk(&entry.path(), base, depth + 1, max_depth, skip, out);
            } else {
                out.push(format!("{}{}", prefix, rel.rsplit('/').next().unwrap_or(&rel)));
            }
            if out.len() > 500 { return; }
        }
    }

    walk(path, path, 0, max_depth, &skip_dirs, &mut lines);
    if lines.len() > 500 {
        lines.truncate(500);
        lines.push("... (truncated)".to_string());
    }
    Ok(lines.join("\n"))
}

/// Execute a tool call and return the result as a string.
fn execute_tool_call(tool_name: &str, arguments_json: &str, cwd: &str) -> String {
    let args: serde_json::Value = match serde_json::from_str(arguments_json) {
        Ok(v) => v,
        Err(e) => return format!("Error parsing arguments: {}", e),
    };

    match tool_name {
        "read_file" => {
            let rel_path = args["path"].as_str().unwrap_or("");
            match resolve_and_validate_path(cwd, rel_path) {
                Ok(abs) => {
                    match std::fs::read_to_string(&abs) {
                        Ok(content) => {
                            if content.len() > 102_400 {
                                format!("{}\n... (file truncated at 100KB, total size: {} bytes)", &content[..102_400], content.len())
                            } else {
                                content
                            }
                        }
                        Err(e) => format!("Error reading file: {}", e),
                    }
                }
                Err(e) => e,
            }
        }
        "search_files" => {
            let query = args["query"].as_str().unwrap_or("");
            let sub_path = args["path"].as_str().unwrap_or(".");
            let search_root = match resolve_and_validate_path(cwd, sub_path) {
                Ok(p) => p.to_string_lossy().to_string(),
                Err(e) => return e,
            };
            match search_file_contents_sync(search_root, query.to_string(), false, Some(50)) {
                Ok(result) => {
                    if result.matches.is_empty() {
                        "No matches found.".to_string()
                    } else {
                        let mut out = String::new();
                        for m in &result.matches {
                            out.push_str(&format!("{}:{}: {}\n", m.path, m.line_number, m.line.trim()));
                        }
                        if result.truncated {
                            out.push_str("... (results truncated)\n");
                        }
                        out
                    }
                }
                Err(e) => format!("Search error: {}", e),
            }
        }
        "list_files" => {
            let rel_path = args["path"].as_str().unwrap_or(".");
            let depth = args["depth"].as_u64().unwrap_or(2).min(3) as usize;
            match resolve_and_validate_path(cwd, rel_path) {
                Ok(abs) => list_directory_flat(&abs, depth).unwrap_or_else(|e| format!("Error: {}", e)),
                Err(e) => e,
            }
        }
        "get_git_status" => {
            match GitService::get_status(cwd) {
                Ok(status) => {
                    let mut out = format!("Branch: {}\n", status.branch);
                    if status.ahead > 0 { out.push_str(&format!("Ahead: {}\n", status.ahead)); }
                    if status.behind > 0 { out.push_str(&format!("Behind: {}\n", status.behind)); }
                    if !status.staged.is_empty() {
                        out.push_str(&format!("Staged ({}):\n", status.staged.len()));
                        for f in &status.staged { out.push_str(&format!("  {}\n", f)); }
                    }
                    if !status.unstaged.is_empty() {
                        out.push_str(&format!("Unstaged ({}):\n", status.unstaged.len()));
                        for f in &status.unstaged { out.push_str(&format!("  {}\n", f)); }
                    }
                    if !status.untracked.is_empty() {
                        out.push_str(&format!("Untracked ({}):\n", status.untracked.len()));
                        for f in &status.untracked { out.push_str(&format!("  {}\n", f)); }
                    }
                    if status.staged.is_empty() && status.unstaged.is_empty() && status.untracked.is_empty() {
                        out.push_str("Working tree clean\n");
                    }
                    out
                }
                Err(e) => format!("Not a git repository or error: {}", e),
            }
        }
        _ => format!("Unknown tool: {}", tool_name),
    }
}

/// Build NLT tool definitions for the Groq API.
fn build_nlt_tools() -> Vec<Tool> {
    vec![
        Tool {
            tool_type: "function".into(),
            function: ToolFunction {
                name: "read_file".into(),
                description: "Read the contents of a file. Use this to inspect config files, scripts, source code, etc.".into(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": {
                            "type": "string",
                            "description": "Relative path to the file from the project root"
                        }
                    },
                    "required": ["path"]
                }),
            },
        },
        Tool {
            tool_type: "function".into(),
            function: ToolFunction {
                name: "search_files".into(),
                description: "Search for a text pattern across project files (case-insensitive grep). Returns matching file paths, line numbers, and line contents.".into(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "query": {
                            "type": "string",
                            "description": "The text pattern to search for"
                        },
                        "path": {
                            "type": "string",
                            "description": "Subdirectory to search within (relative to project root, defaults to '.')"
                        }
                    },
                    "required": ["query"]
                }),
            },
        },
        Tool {
            tool_type: "function".into(),
            function: ToolFunction {
                name: "list_files".into(),
                description: "List files and directories in a given path. Returns a tree-like flat listing.".into(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": {
                            "type": "string",
                            "description": "Relative path to list (defaults to '.')"
                        },
                        "depth": {
                            "type": "integer",
                            "description": "Maximum depth to recurse (1-3, defaults to 2)"
                        }
                    },
                    "required": []
                }),
            },
        },
        Tool {
            tool_type: "function".into(),
            function: ToolFunction {
                name: "get_git_status".into(),
                description: "Get the current git status: branch name, staged/unstaged/untracked files, ahead/behind counts.".into(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {},
                    "required": []
                }),
            },
        },
    ]
}

/// Build the enhanced NLT system prompt.
fn build_nlt_system_prompt(shell_name: &str, folder_info: &str, config_info: &str) -> String {
    let os_name = if cfg!(target_os = "macos") { "macOS" }
        else if cfg!(target_os = "linux") { "Linux" }
        else { "Windows" };

    format!(
        r#"You are a terminal command assistant running on {os_name} with {shell_name} shell.
You help users by suggesting the right terminal command for their request.

You have tools to gather context about the project before suggesting a command. Use them when you need to understand the project structure, read config files, check git status, or search for relevant code.

## Guidelines
- **Safety**: Never suggest destructive commands (rm -rf /, drop database, force push to main) without a clear warning. Prefer reversible operations. Never expose secrets inline.
- **VCS awareness**: Consider the git status when relevant. Suggest standard git workflows.
- **Command quality**: Return shell-compatible commands for {shell_name}. Use project tools (npm/cargo/make/etc.) when available. Chain related commands with &&.
- **Tool usage**: If the user's request is simple and obvious (e.g., "list files"), respond directly. For anything project-specific (e.g., "run the app", "run the tests", "build"), ALWAYS use tools first to read config files (package.json, Cargo.toml, Makefile, etc.) and understand the actual project setup before suggesting a command. Do NOT guess based on folder structure alone.
- **Framework awareness**: Many projects use meta-frameworks (e.g., Tauri wraps a web app — use `npm run tauri dev` not `npm run dev`; Next.js has `next dev` not `vite`). When you see a src-tauri/ directory, this is a Tauri app. Read the relevant configs to find the correct dev/build commands.
- **Efficiency**: Don't call tools unnecessarily. 1-3 tool calls should usually be enough.

## Project Context
{folder_info}
{config_info}

## Critical Rules
- NEVER ask clarifying questions. NEVER present multiple options to the user. NEVER be conversational.
- You MUST always pick the single most likely command and return it.
- If the request is ambiguous (e.g., "run this"), use your tools to inspect the project and choose the best command (e.g., for a Tauri app, choose `npm run tauri dev`).
- Do NOT explain your reasoning. Do NOT describe what you found. Do NOT narrate your thought process.
- Your ENTIRE response must be a single JSON object. No prose before or after it. No markdown fences.

## Response Format
Respond with ONLY this JSON (nothing else):
{{"command": "the shell command", "explanation": "brief optional explanation"}}"#,
        os_name = os_name,
        shell_name = shell_name,
        folder_info = folder_info,
        config_info = config_info
    )
}

/// Try to extract a JSON object containing "command" from a string that may have prose around it.
fn extract_json_object(text: &str) -> Option<NltResponse> {
    // Find the first '{' and try progressively larger substrings ending at each '}'
    let start = text.find('{')?;
    for (i, c) in text[start..].char_indices() {
        if c == '}' {
            let candidate = &text[start..start + i + 1];
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(candidate) {
                if let Some(cmd) = val.get("command").and_then(|v| v.as_str()) {
                    return Some(NltResponse {
                        command: cmd.to_string(),
                        explanation: val.get("explanation").and_then(|v| v.as_str()).map(|s| s.to_string()),
                    });
                }
            }
        }
    }
    None
}

/// Parse the LLM's final response into an NltResponse, with fallback for plain text.
fn parse_final_response(content: &str) -> NltResponse {
    let trimmed = content.trim();

    // Try stripping markdown fences
    let json_str = trimmed
        .strip_prefix("```json").or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed)
        .strip_suffix("```")
        .unwrap_or(trimmed)
        .trim();

    // Try parsing as JSON NltResponse directly
    if let Ok(resp) = serde_json::from_str::<NltResponse>(json_str) {
        return resp;
    }

    // Try parsing as a JSON object with "command"
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(json_str) {
        if let Some(cmd) = val.get("command").and_then(|v| v.as_str()) {
            return NltResponse {
                command: cmd.to_string(),
                explanation: val.get("explanation").and_then(|v| v.as_str()).map(|s| s.to_string()),
            };
        }
    }

    // Try extracting JSON from surrounding prose (models often add reasoning text)
    if let Some(resp) = extract_json_object(trimmed) {
        return resp;
    }

    // Fallback: treat entire content as a raw command
    let command = trimmed
        .trim_matches('`')
        .trim_matches('"')
        .trim_matches('\'')
        .trim()
        .to_string();
    NltResponse { command, explanation: None }
}

/// Cap tool output without splitting a UTF-8 character.
fn truncate_tool_output(mut output: String) -> String {
    const MAX_BYTES: usize = 30_000;
    if output.len() > MAX_BYTES {
        let mut end = MAX_BYTES;
        while !output.is_char_boundary(end) {
            end -= 1;
        }
        output.truncate(end);
        output.push_str("\n... (output truncated)");
    }
    output
}

/// Concatenate the assistant text from a Responses API `output` array.
fn responses_output_text(output: &[serde_json::Value]) -> String {
    output.iter()
        .filter(|item| item["type"] == "message")
        .filter_map(|item| item["content"].as_array())
        .flatten()
        .filter(|part| part["type"] == "output_text")
        .filter_map(|part| part["text"].as_str())
        .collect()
}

/// Run the NLT tool loop on OpenAI's Responses API. Current OpenAI reasoning models
/// reject function tools on Chat Completions.
/// `progress` receives (status, message, tool_name, iteration).
async fn openai_nlt_request(
    client: &reqwest::Client,
    api_key: &str,
    config: &ProviderConfig,
    system_prompt: &str,
    user_msg: &str,
    cwd: &str,
    progress: impl Fn(&str, String, Option<String>, usize),
) -> Result<NltResponse, String> {
    let max_iterations = 8;
    let started = std::time::Instant::now();
    let timeout = Duration::from_secs(30);

    let tools: Vec<serde_json::Value> = build_nlt_tools().into_iter().map(|t| serde_json::json!({
        "type": "function",
        "name": t.function.name,
        "description": t.function.description,
        "parameters": t.function.parameters,
        // Responses defaults to strict, which doesn't allow our optional parameters
        "strict": false,
    })).collect();
    let mut input = vec![serde_json::json!({ "role": "user", "content": user_msg })];

    for iteration in 0..max_iterations {
        if started.elapsed() > timeout {
            let message = "Request timed out after 30 seconds".to_string();
            progress("error", message.clone(), None, iteration);
            return Err(message);
        }

        let response = client
            .post("https://api.openai.com/v1/responses")
            .bearer_auth(api_key)
            .json(&serde_json::json!({
                "model": config.nlt_model,
                "instructions": system_prompt,
                "input": input,
                "tools": tools,
                "reasoning": { "effort": "low" },
                "max_output_tokens": config.nlt_max_tokens,
                // Nothing is stored server-side, so reasoning is replayed from its encrypted form
                "store": false,
                "include": ["reasoning.encrypted_content"],
            }))
            .send()
            .await
            .map_err(|e| e.to_string())?;

        if !response.status().is_success() {
            let error_text = response.text().await.unwrap_or_default();
            return Err(format!("API error: {}", error_text));
        }

        let body: serde_json::Value = response.json().await.map_err(|e| e.to_string())?;
        if body["status"] != "completed" {
            let reason = body["incomplete_details"]["reason"].as_str()
                .or_else(|| body["error"]["message"].as_str())
                .unwrap_or("unknown reason");
            return Err(format!("AI response did not complete: {}", reason));
        }
        let output = body["output"].as_array().cloned().unwrap_or_default();

        let calls: Vec<(String, String, String)> = output.iter()
            .filter(|item| item["type"] == "function_call")
            .map(|item| {
                let field = |key: &str| item[key].as_str().unwrap_or_default().to_string();
                (field("call_id"), field("name"), field("arguments"))
            })
            .collect();

        if calls.is_empty() {
            let text = responses_output_text(&output);
            if text.trim().is_empty() {
                return Err("No response from AI".to_string());
            }
            let nlt_response = parse_final_response(&text);
            progress("done", "Command ready".into(), None, iteration + 1);
            println!("[NLT] Final response: {:?}", nlt_response);
            return Ok(nlt_response);
        }

        // Reasoning items must be passed back unchanged alongside their tool calls
        input.extend(output);
        for (call_id, name, arguments) in calls {
            println!("[NLT] OpenAI tool call: {}({})", name, arguments);
            progress("tool_call", format!("Calling {}...", name), Some(name.clone()), iteration + 1);
            let result = truncate_tool_output(execute_tool_call(&name, &arguments, cwd));
            input.push(serde_json::json!({
                "type": "function_call_output",
                "call_id": call_id,
                "output": result,
            }));
        }
    }

    progress("error", "Too many tool-calling iterations".into(), None, max_iterations);
    Err("AI used too many tool calls without producing a final answer".to_string())
}

#[tauri::command]
async fn ai_shell_command(
    request: String,
    context: ProjectContext,
    cwd: String,
    api_key: String,
    provider: Option<String>,
    model: Option<String>,
    request_id: String,
    app_handle: tauri::AppHandle,
) -> Result<NltResponse, String> {
    if api_key.is_empty() {
        return Err("No API key provided. Set your API key in Settings.".to_string());
    }

    let provider_str = provider.as_deref().unwrap_or("groq");
    let mut prov_config = get_provider_config(provider_str);
    if let Some(m) = model {
        if !m.is_empty() {
            prov_config.commit_model = m.clone();
            prov_config.nlt_model = m;
        }
    }

    // Detect the user's default shell
    let default_shell = std::env::var("SHELL").unwrap_or_else(|_| {
        #[cfg(target_os = "macos")]
        { "/bin/zsh".to_string() }
        #[cfg(target_os = "linux")]
        { "/bin/bash".to_string() }
        #[cfg(target_os = "windows")]
        { "powershell.exe".to_string() }
    });
    let shell_name = default_shell.rsplit('/').next().unwrap_or(&default_shell);

    let config_info = context.config_snippet.clone()
        .map(|s| format!("\n{}", s))
        .unwrap_or_default();
    let folder_info = context.folder_structure.clone()
        .map(|s| format!("\n=== Project structure ===\n{}", s))
        .unwrap_or_default();

    let system_prompt = build_nlt_system_prompt(shell_name, &folder_info, &config_info);
    let user_msg = format!("User request: {}", request);

    let client = http_client();
    let max_iterations = 8;
    let started = std::time::Instant::now();
    let timeout = Duration::from_secs(30);

    // Emit initial progress
    let _ = app_handle.emit("nlt-progress", NltProgressEvent {
        request_id: request_id.clone(),
        status: "thinking".into(),
        message: "Analyzing your request...".into(),
        tool_name: None,
        iteration: 0,
    });

    if prov_config.is_claude {
        // --- Claude tool-calling path ---
        let claude_tools: Vec<ClaudeTool> = build_nlt_tools().into_iter().map(|t| ClaudeTool {
            name: t.function.name,
            description: t.function.description,
            input_schema: t.function.parameters,
        }).collect();

        let mut claude_messages: Vec<ClaudeMessage> = vec![
            ClaudeMessage { role: "user".into(), content: ClaudeContent::Text(user_msg.clone()) },
        ];

        for iteration in 0..max_iterations {
            if started.elapsed() > timeout {
                let _ = app_handle.emit("nlt-progress", NltProgressEvent {
                    request_id: request_id.clone(),
                    status: "error".into(),
                    message: "Request timed out after 30 seconds".into(),
                    tool_name: None,
                    iteration,
                });
                return Err("Request timed out after 30 seconds".to_string());
            }

            let claude_request = ClaudeRequest {
                model: prov_config.nlt_model.clone(),
                max_tokens: prov_config.nlt_max_tokens,
                system: Some(system_prompt.clone()),
                messages: claude_messages.clone(),
                output_config: serde_json::json!({ "effort": "low" }),
                tools: Some(claude_tools.clone()),
            };

            let response = client
                .post(&prov_config.endpoint)
                .header("x-api-key", &api_key)
                .header("anthropic-version", "2023-06-01")
                .header("Content-Type", "application/json")
                .json(&claude_request)
                .send()
                .await
                .map_err(|e| e.to_string())?;

            if !response.status().is_success() {
                let error_text = response.text().await.unwrap_or_default();
                return Err(format!("API error: {}", error_text));
            }

            let claude_response: ClaudeResponse = response.json().await.map_err(|e| e.to_string())?;
            let stop_reason = claude_response.stop_reason.as_deref().unwrap_or("end_turn");

            // Check if we have tool_use blocks
            let tool_uses: Vec<&ClaudeResponseBlock> = claude_response.content.iter()
                .filter(|b| matches!(b, ClaudeResponseBlock::ToolUse { .. }))
                .collect();

            if stop_reason == "tool_use" && !tool_uses.is_empty() {
                // Build assistant message with all response blocks
                let assistant_blocks: Vec<ClaudeContentBlock> = claude_response.content.iter().filter_map(|b| {
                    match b {
                        ClaudeResponseBlock::Text { text } => Some(ClaudeContentBlock::Text { text: text.clone() }),
                        ClaudeResponseBlock::Thinking { thinking, signature } => Some(ClaudeContentBlock::Thinking {
                            thinking: thinking.clone(), signature: signature.clone(),
                        }),
                        ClaudeResponseBlock::ToolUse { id, name, input } => Some(ClaudeContentBlock::ToolUse {
                            id: id.clone(), name: name.clone(), input: input.clone(),
                        }),
                        ClaudeResponseBlock::Other => None,
                    }
                }).collect();

                claude_messages.push(ClaudeMessage {
                    role: "assistant".into(),
                    content: ClaudeContent::Blocks(assistant_blocks),
                });

                // Execute each tool call and build tool_result blocks
                let mut result_blocks: Vec<ClaudeContentBlock> = Vec::new();
                for tu in &tool_uses {
                    if let ClaudeResponseBlock::ToolUse { id, name, input } = tu {
                        println!("[NLT] Claude tool call: {}({})", name, input);

                        let _ = app_handle.emit("nlt-progress", NltProgressEvent {
                            request_id: request_id.clone(),
                            status: "tool_call".into(),
                            message: format!("Calling {}...", name),
                            tool_name: Some(name.clone()),
                            iteration: iteration + 1,
                        });

                        let args_str = serde_json::to_string(input).unwrap_or_default();
                        let result = execute_tool_call(name, &args_str, &cwd);
                        let result = if result.len() > 30_000 {
                            format!("{}\n... (output truncated)", &result[..30_000])
                        } else {
                            result
                        };

                        result_blocks.push(ClaudeContentBlock::ToolResult {
                            tool_use_id: id.clone(),
                            content: result,
                        });
                    }
                }

                claude_messages.push(ClaudeMessage {
                    role: "user".into(),
                    content: ClaudeContent::Blocks(result_blocks),
                });
                continue;
            }

            // Final text response
            let text = claude_response.content.iter()
                .filter_map(|b| if let ClaudeResponseBlock::Text { text } = b { Some(text.as_str()) } else { None })
                .collect::<Vec<_>>()
                .join("");

            let nlt_response = parse_final_response(&text);

            let _ = app_handle.emit("nlt-progress", NltProgressEvent {
                request_id: request_id.clone(),
                status: "done".into(),
                message: "Command ready".into(),
                tool_name: None,
                iteration: iteration + 1,
            });

            println!("[NLT] Final response: {:?}", nlt_response);
            return Ok(nlt_response);
        }

        let _ = app_handle.emit("nlt-progress", NltProgressEvent {
            request_id: request_id.clone(),
            status: "error".into(),
            message: "Too many tool-calling iterations".into(),
            tool_name: None,
            iteration: max_iterations,
        });
        Err("AI used too many tool calls without producing a final answer".to_string())
    } else if provider_str == "openai" {
        // --- OpenAI Responses API path ---
        openai_nlt_request(
            &client, &api_key, &prov_config, &system_prompt, &user_msg, &cwd,
            |status, message, tool_name, iteration| {
                let _ = app_handle.emit("nlt-progress", NltProgressEvent {
                    request_id: request_id.clone(),
                    status: status.into(),
                    message,
                    tool_name,
                    iteration,
                });
            },
        ).await
    } else {
        // --- OpenAI-compatible Chat Completions path (Groq) ---
        let mut messages = vec![
            AiMessage::system(&system_prompt),
            AiMessage::user(&user_msg),
        ];

        let tools = build_nlt_tools();
        let mut use_tools = true;

        for iteration in 0..max_iterations {
            if started.elapsed() > timeout {
                let _ = app_handle.emit("nlt-progress", NltProgressEvent {
                    request_id: request_id.clone(),
                    status: "error".into(),
                    message: "Request timed out after 30 seconds".into(),
                    tool_name: None,
                    iteration,
                });
                return Err("Request timed out after 30 seconds".to_string());
            }

            let ai_request = AiRequest {
                model: prov_config.nlt_model.clone(),
                messages: messages.clone(),
                temperature: if prov_config.supports_temperature { Some(0.1) } else { None },
                max_tokens: if prov_config.use_max_completion_tokens { None } else { Some(prov_config.nlt_max_tokens) },
                max_completion_tokens: if prov_config.use_max_completion_tokens { Some(prov_config.nlt_max_tokens) } else { None },
                tools: if use_tools { Some(tools.clone()) } else { None },
                tool_choice: None,
            };

            let response = client
                .post(&prov_config.endpoint)
                .header("Authorization", format!("Bearer {}", api_key))
                .header("Content-Type", "application/json")
                .json(&ai_request)
                .send()
                .await
                .map_err(|e| e.to_string())?;

            if !response.status().is_success() {
                let error_text = response.text().await.unwrap_or_default();

                // If tool calling failed, retry without tools
                if use_tools && (error_text.contains("tool_use_failed") || error_text.contains("tool call validation")) {
                    println!("[NLT] Tool call validation failed, retrying without tools");
                    let _ = app_handle.emit("nlt-progress", NltProgressEvent {
                        request_id: request_id.clone(),
                        status: "thinking".into(),
                        message: "Retrying without tools...".into(),
                        tool_name: None,
                        iteration: iteration + 1,
                    });
                    use_tools = false;
                    messages.truncate(2);
                    continue;
                }

                return Err(format!("API error: {}", error_text));
            }

            let ai_response: AiResponse = response.json().await.map_err(|e| e.to_string())?;
            let choice = ai_response.choices.into_iter().next()
                .ok_or("No response from AI")?;

            let finish_reason = choice.finish_reason.as_deref().unwrap_or("stop");

            if finish_reason == "tool_calls" {
                if let Some(tool_calls) = &choice.message.tool_calls {
                    messages.push(choice.message.clone());

                    for tc in tool_calls {
                        let tool_name = &tc.function.name;
                        println!("[NLT] Tool call: {}({})", tool_name, &tc.function.arguments);

                        let _ = app_handle.emit("nlt-progress", NltProgressEvent {
                            request_id: request_id.clone(),
                            status: "tool_call".into(),
                            message: format!("Calling {}...", tool_name),
                            tool_name: Some(tool_name.clone()),
                            iteration: iteration + 1,
                        });

                        let result = execute_tool_call(tool_name, &tc.function.arguments, &cwd);
                        let result = if result.len() > 30_000 {
                            format!("{}\n... (output truncated)", &result[..30_000])
                        } else {
                            result
                        };

                        messages.push(AiMessage::tool_result(&tc.id, tool_name, &result));
                    }
                    continue;
                }
            }

            // finish_reason == "stop" or no tool calls - parse final response
            let content = choice.message.content.as_deref().unwrap_or("");
            let nlt_response = parse_final_response(content);

            let _ = app_handle.emit("nlt-progress", NltProgressEvent {
                request_id: request_id.clone(),
                status: "done".into(),
                message: "Command ready".into(),
                tool_name: None,
                iteration: iteration + 1,
            });

            println!("[NLT] Final response: {:?}", nlt_response);
            return Ok(nlt_response);
        }

        let _ = app_handle.emit("nlt-progress", NltProgressEvent {
            request_id: request_id.clone(),
            status: "error".into(),
            message: "Too many tool-calling iterations".into(),
            tool_name: None,
            iteration: max_iterations,
        });
        Err("AI used too many tool calls without producing a final answer".to_string())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env_logger::init();

    let data_dir = dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("orca");
    std::fs::create_dir_all(&data_dir).ok();

    let db = match Database::new(data_dir.join("orca.db")) {
        Ok(db) => db,
        Err(e) => {
            eprintln!("Failed to initialize database: {}", e);
            std::process::exit(1);
        }
    };

    // Load portal config from database
    let portal_config = db.get_portal_config().unwrap_or_default();
    let portal_was_enabled = portal_config.is_enabled;
    let portal_port = portal_config.port;

    let state = Arc::new(AppState {
        terminals: Mutex::new(HashMap::new()),
        database: Mutex::new(db),
        portal_enabled: Mutex::new(portal_was_enabled),
        git_watchers: Mutex::new(HashMap::new()),
        file_watchers: Mutex::new(HashMap::new()),
        portal: Mutex::new(None),
    });
    let state_for_portal = state.clone();

    let context = tauri::generate_context!();
    #[cfg(target_os = "macos")]
    let context = {
        let mut context = context;
        // The main webview handles phone commands even while its window is hidden.
        if let Some(main) = context.config_mut().app.windows.iter_mut().find(|w| w.label == "main") {
            main.background_throttling = Some(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);
        }
        context
    };
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_plugin_system_components::init());
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            // Debug
            debug_log,
            get_home_dir,
            request_microphone_permission,
            #[cfg(target_os = "macos")]
            screen_recording_permission,
            #[cfg(target_os = "macos")]
            accessibility_permission,
            #[cfg(target_os = "macos")]
            open_mac_permission_settings,
            // Terminal
            spawn_terminal,
            write_terminal,
            write_terminal_bytes,
            resize_terminal,
            kill_terminal,
            kill_terminals,
            list_terminals,
            clear_terminals,
            get_terminal_buffer,
            desktop_surface,
            replay_terminal,
            rename_terminal,
            // Git
            is_git_repo,
            get_status,
            get_diff,
            commit,
            flatten_nested_repo,
            add_as_submodule,
            get_branches,
            checkout_branch,
            create_branch,
            get_history,
            get_commit_diff,
            discard_file,
            discard_files,
            add_to_gitignore,
            get_remote_url,
            discard_hunk,
            edit_file_line,
            checkout_commit,
            reset_to_commit,
            revert_commit,
            init_repo,
            clone_repo,
            fetch_remote,
            pull_remote,
            get_branch_tracking_remote,
            push_remote,
            publish_branch,
            watch_repo,
            unwatch_repo,
            list_worktrees,
            create_worktree,
            remove_worktree,
            prune_worktrees,
            lock_worktree,
            unlock_worktree,
            // Stash
            stash_save,
            stash_list,
            stash_apply,
            stash_pop,
            stash_drop,
            // Merge
            merge_branch,
            abort_merge,
            continue_merge,
            // Conflicts
            get_conflicted_files,
            get_conflict_content,
            resolve_conflict,
            resolve_conflict_with_side,
            // Undo
            undo_last_commit,
            // Rebase
            rebase_onto,
            rebase_continue,
            rebase_abort,
            cherry_pick_commit,
            // Tags
            list_tags,
            create_tag,
            delete_tag,
            push_tag,
            // Line staging
            stage_lines,
            // Image diff
            get_old_file_content,
            // GitHub
            github_get_user,
            github_get_cli_token,
            github_list_pull_requests,
            github_create_pull_request,
            github_get_pr_checks,
            github_merge_pull_request,
            github_parse_remote_url,
            // Project
            add_project,
            update_workspace,
            remove_project,
            get_project,
            get_all_projects,
            // File system
            open_folder_dialog,
            open_in_finder,
            reveal_in_file_manager,
            open_file_in_editor,
            open_in_terminal_editor,
            list_directories,
            get_shell_history,
            record_project_command,
            get_project_shell_history,
            get_file_tree,
            search_file_contents,
            delete_file,
            rename_file,
            save_clipboard_image,
            read_text_file,
            read_file_base64,
            create_empty_file,
            write_text_file,
            create_directory,
            watch_project_files,
            unwatch_project_files,
            save_project_file,
            load_project_file,
            // Assistants
            check_installed_assistants,
            check_commands_installed,
            install_assistant,
            // AI
            generate_commit_message,
            test_ai_connection,
            scan_project_context,
            ai_shell_command,
            // Portal
            keep_portal_window,
            set_portal_enabled,
            get_portal_config,
            portal_enable,
            portal_disable,
            portal_regenerate_pairing,
            portal_get_status,
            portal_remove_device,
            portal_set_device_name,
            portal_set_port,
            portal_set_theme,
            portal_send_message,
            portal_register_mobile_terminal,
        ])
        .setup(move |app| {
            // Warm up the PTY system early to avoid first-spawn delays
            // This initializes the native PTY interface before any terminal is created
            std::thread::spawn(|| {
                let _ = native_pty_system();
            });

            // Start listening again if the portal was on last run, so a restart
            // doesn't silently strand paired phones.
            if portal_was_enabled {
                start_portal(app.handle(), &state_for_portal, portal_port);
            }

            // System tray icon (disabled for now - was used for portal background mode)
            // let new_window_item = MenuItemBuilder::with_id("new_window", "New Window").build(app)?;
            // let show_item = MenuItemBuilder::with_id("show", "Show Orca").build(app)?;
            // let quit_item = MenuItemBuilder::with_id("quit", "Quit").build(app)?;
            // let tray_menu = MenuBuilder::new(app)
            //     .item(&new_window_item)
            //     .item(&show_item)
            //     .separator()
            //     .item(&quit_item)
            //     .build()?;
            // let tray_icon = Image::from_bytes(include_bytes!("../icons/tray-icon.png"))
            //     .expect("Failed to load tray icon");
            // let _tray = TrayIconBuilder::new()
            //     .icon(tray_icon)
            //     .menu(&tray_menu)
            //     .tooltip("Orca - Running in background")
            //     .on_menu_event(|app, event| {
            //         match event.id().as_ref() {
            //             "new_window" => { /* ... */ }
            //             "show" => { /* ... */ }
            //             "quit" => { app.exit(0); }
            //             _ => {}
            //         }
            //     })
            //     .on_tray_icon_event(|tray, event| { /* ... */ })
            //     .build(app)?;

            // Create custom macOS menu with proper app name
            #[cfg(target_os = "macos")]
            {
                let check_for_updates_item = MenuItemBuilder::with_id("check_for_updates", "Check for Updates...").build(app)?;
                let app_menu = Submenu::with_items(
                    app,
                    "Tailtop",
                    true,
                    &[
                        &PredefinedMenuItem::about(app, Some("About Tailtop"), None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &check_for_updates_item,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::services(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::hide(app, Some("Hide Tailtop"))?,
                        &PredefinedMenuItem::hide_others(app, None)?,
                        &PredefinedMenuItem::show_all(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::quit(app, Some("Quit Tailtop"))?,
                    ],
                )?;

                let edit_menu = Submenu::with_items(
                    app,
                    "Edit",
                    true,
                    &[
                        &PredefinedMenuItem::undo(app, None)?,
                        &PredefinedMenuItem::redo(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::cut(app, None)?,
                        &PredefinedMenuItem::copy(app, None)?,
                        &PredefinedMenuItem::paste(app, None)?,
                        &PredefinedMenuItem::select_all(app, None)?,
                    ],
                )?;

                let file_menu = Submenu::with_items(
                    app,
                    "File",
                    true,
                    &[
                        &MenuItemBuilder::with_id("new_window", "New Window")
                            .accelerator("CmdOrCtrl+N")
                            .build(app)?,
                    ],
                )?;

                let window_menu = Submenu::with_items(
                    app,
                    "Window",
                    true,
                    &[
                        &PredefinedMenuItem::minimize(app, None)?,
                        &PredefinedMenuItem::maximize(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::close_window(app, None)?,
                    ],
                )?;

                let menu = Menu::with_items(app, &[&app_menu, &file_menu, &edit_menu, &window_menu])?;
                app.set_menu(menu)?;
            }

            Ok(())
        })
        .on_menu_event(|app, event| {
            match event.id().as_ref() {
                "check_for_updates" => {
                    let _ = app.emit("check-for-updates", ());
                }
                "new_window" => {
                    let _ = app.emit("new-window", ());
                }
                _ => {}
            }
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if keep_portal_window(window.clone(), window.state()) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(context)
        .expect("error while building tauri application")
        .run(|_app_handle, _event| {
            // Handle dock icon click on macOS when no windows are visible
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { has_visible_windows, .. } = &_event {
                if !has_visible_windows {
                    if let Some(window) = _app_handle.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            }

            // Handle file associations - when a .orca file is double-clicked (macOS only)
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                for url in urls {
                    // Convert URL to file path
                    if let Ok(path) = url.to_file_path() {
                        if let Some(ext) = path.extension() {
                            if ext == "orca" {
                                if let Some(path_str) = path.to_str() {
                                    // Show and focus the main window
                                    if let Some(window) = _app_handle.get_webview_window("main") {
                                        let _ = window.show();
                                        let _ = window.set_focus();
                                        // Emit event to frontend to open the workspace file
                                        let _ = window.emit("open-workspace-file", path_str);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        });
}

#[cfg(test)]
mod nlt_tests {
    use super::*;

    #[test]
    fn truncates_tool_output_on_char_boundary() {
        assert_eq!(truncate_tool_output("short".into()), "short");
        // 3-byte characters offset by one, so byte 30,000 falls inside a character
        let result = truncate_tool_output(format!("a{}", "€".repeat(10_001)));
        assert!(result.ends_with("€\n... (output truncated)"));
    }

    #[test]
    fn reads_only_message_text_from_responses_output() {
        let output = vec![
            serde_json::json!({ "type": "reasoning", "summary": [], "encrypted_content": "x" }),
            serde_json::json!({ "type": "message", "content": [
                { "type": "output_text", "text": "{\"command\":" },
                { "type": "output_text", "text": "\"ls\"}" },
            ]}),
        ];
        assert_eq!(parse_final_response(&responses_output_text(&output)).command, "ls");
    }

    /// Calls the real API: `OPENAI_API_KEY=... cargo test live_openai_nlt -- --ignored`
    #[tokio::test]
    #[ignore]
    async fn live_openai_nlt() {
        let api_key = std::env::var("OPENAI_API_KEY").expect("OPENAI_API_KEY");
        let cwd = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
        let prompt = build_nlt_system_prompt("zsh", "", "");
        let run = |model: &'static str| {
            let (api_key, prompt) = (&api_key, &prompt);
            async move {
                let mut config = get_provider_config("openai");
                config.nlt_model = model.into();
                let tool_calls = std::sync::atomic::AtomicUsize::new(0);
                let response = openai_nlt_request(
                    &http_client(), api_key, &config, prompt,
                    "User request: run this project's desktop app in dev mode", cwd,
                    |status, _, _, _| if status == "tool_call" {
                        tool_calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    },
                ).await.unwrap();
                println!("{model}: {response:?}");
                assert!(tool_calls.into_inner() > 0, "{model} used no tools");
                assert!(response.command.contains("tauri"), "{model}: {}", response.command);
            }
        };
        tokio::join!(run("gpt-6.2-sol"), run("gpt-6-luna"));
    }
}
