//! Remote Portal: a WebSocket server that Orca on a phone connects to directly
//! over the tailnet. There is no relay; Tailscale carries (and encrypts) the
//! traffic, and the pairing passphrase decides which tailnet devices may drive
//! this desktop.

use super::database::{LinkedDevice, PortalConfig};
use super::AppState;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{async_runtime, AppHandle, Emitter};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

pub const DEFAULT_PORT: u16 = 47821;

#[derive(Debug, Clone, Serialize)]
struct ProjectFolderInfo {
    id: String,
    name: String,
    path: String,
}

#[derive(Debug, Clone, Serialize)]
struct ProjectInfo {
    id: String,
    name: String,
    path: String,
    #[serde(rename = "lastOpened")]
    last_opened: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    folders: Option<Vec<ProjectFolderInfo>>,
}

struct Client {
    tx: mpsc::UnboundedSender<String>,
    /// Linked device this connection authenticated as; None until paired/resumed.
    device_id: Option<String>,
    /// Terminals whose output this client wants.
    terminals: HashSet<String>,
}

struct Inner {
    app: AppHandle,
    clients: Mutex<HashMap<u64, Client>>,
    /// Command id -> client that sent it, so the response goes back to that phone only.
    pending: Mutex<HashMap<String, u64>>,
    /// Theme pushed by the frontend, sent with every status update.
    theme: Mutex<Value>,
    listening: AtomicBool,
    next_client: AtomicU64,
    /// When recent wrong-passphrase attempts happened, to slow down guessing.
    failed_pairings: Mutex<VecDeque<Instant>>,
}

/// More wrong passphrases than this inside the window and pairing pauses for
/// everyone until the window clears. A person mistyping never gets near it.
const MAX_FAILED_PAIRINGS: usize = 8;
const FAILED_PAIRING_WINDOW: Duration = Duration::from_secs(60);

pub struct Portal {
    inner: Arc<Inner>,
    accept_task: Mutex<Option<async_runtime::JoinHandle<()>>>,
}

/// Tailscale's CGNAT range (100.64.0.0/10) and its IPv6 ULA prefix.
fn is_tailnet(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 100 && (o[1] & 0xc0) == 64
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_tailnet(IpAddr::V4(v4));
            }
            let s = v6.segments();
            s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
        }
    }
}

fn is_allowed_peer(ip: IpAddr) -> bool {
    let ip = match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(ip),
        v4 => v4,
    };
    ip.is_loopback() || is_tailnet(ip)
}

/// This machine's tailnet IPv4 address, if Tailscale is up.
pub fn tailscale_ip() -> Option<Ipv4Addr> {
    if_addrs::get_if_addrs().ok()?.into_iter().find_map(|iface| match iface.ip() {
        IpAddr::V4(v4) if is_tailnet(IpAddr::V4(v4)) => Some(v4),
        _ => None,
    })
}

/// This machine's MagicDNS name, when the Tailscale CLI is around to ask.
pub fn tailscale_dns_name() -> Option<String> {
    const CANDIDATES: &[&str] = &[
        "tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/usr/local/bin/tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/bin/tailscale",
    ];
    for bin in CANDIDATES {
        let Ok(out) = super::cmd_no_window(bin).args(["status", "--json", "--peers=false"]).output() else {
            continue;
        };
        if !out.status.success() {
            continue;
        }
        let Ok(status) = serde_json::from_slice::<Value>(&out.stdout) else { continue };
        let name = status["Self"]["DNSName"].as_str().unwrap_or("").trim_end_matches('.');
        if !name.is_empty() {
            return Some(name.to_string());
        }
    }
    None
}

fn now_ms() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

impl Portal {
    pub fn new(app: AppHandle) -> Self {
        Self {
            inner: Arc::new(Inner {
                app,
                clients: Mutex::new(HashMap::new()),
                pending: Mutex::new(HashMap::new()),
                theme: Mutex::new(json!({ "theme": "dark" })),
                listening: AtomicBool::new(false),
                next_client: AtomicU64::new(1),
                failed_pairings: Mutex::new(VecDeque::new()),
            }),
            accept_task: Mutex::new(None),
        }
    }

    pub fn is_listening(&self) -> bool {
        self.inner.listening.load(Ordering::Relaxed)
    }

    pub fn connected_clients(&self) -> usize {
        self.inner.clients.lock().values().filter(|c| c.device_id.is_some()).count()
    }

    pub fn set_theme(&self, theme: Value) {
        *self.inner.theme.lock() = theme;
    }

    /// Start listening. Connections from outside the tailnet (and this machine) are refused.
    pub fn start(&self, state: Arc<AppState>, port: u16) {
        self.stop();
        let inner = self.inner.clone();
        let handle = async_runtime::spawn(async move {
            let listener = match TcpListener::bind(("0.0.0.0", port)).await {
                Ok(l) => l,
                Err(e) => {
                    log::error!("[Portal] Failed to listen on port {}: {}", port, e);
                    let _ = inner.app.emit("portal-error", json!({
                        "code": "bind_failed",
                        "message": format!("Could not listen on port {}: {}", port, e),
                    }));
                    return;
                }
            };
            log::info!("[Portal] Listening on port {}", port);
            inner.listening.store(true, Ordering::Relaxed);
            emit_state(&inner);

            loop {
                match listener.accept().await {
                    Ok((stream, addr)) => {
                        if !is_allowed_peer(addr.ip()) {
                            log::warn!("[Portal] Refused connection from {} (not on the tailnet)", addr);
                            continue;
                        }
                        let inner = inner.clone();
                        let state = state.clone();
                        tokio::spawn(async move {
                            serve_client(inner, state, stream, addr).await;
                        });
                    }
                    Err(e) => {
                        log::error!("[Portal] Accept failed: {}", e);
                        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                    }
                }
            }
        });
        *self.accept_task.lock() = Some(handle);
    }

    pub fn stop(&self) {
        if let Some(task) = self.accept_task.lock().take() {
            task.abort();
        }
        // Dropping the senders ends each client's write loop, which closes its socket.
        self.inner.clients.lock().clear();
        self.inner.pending.lock().clear();
        if self.inner.listening.swap(false, Ordering::Relaxed) {
            emit_state(&self.inner);
        }
    }

    /// Close the connections of a device that was unlinked.
    pub fn drop_device(&self, device_id: &str) {
        self.inner.clients.lock().retain(|_, c| c.device_id.as_deref() != Some(device_id));
        emit_state(&self.inner);
    }

    /// Close every authenticated connection (the passphrase changed).
    pub fn drop_all_devices(&self) {
        self.inner.clients.lock().clear();
        emit_state(&self.inner);
    }

    /// A message from the frontend for the phone(s): a command response goes to the
    /// client that asked, anything else to every paired client.
    pub fn send_message(&self, message: &Value) {
        let Ok(text) = serde_json::to_string(message) else { return };
        if message["type"] == "command_response" {
            let request_id = message["requestId"].as_str().unwrap_or("");
            let Some(client_id) = self.inner.pending.lock().remove(request_id) else { return };
            if let Some(client) = self.inner.clients.lock().get(&client_id) {
                let _ = client.tx.send(text);
            }
            return;
        }
        for client in self.inner.clients.lock().values() {
            if client.device_id.is_some() {
                let _ = client.tx.send(text.clone());
            }
        }
    }

    /// Start forwarding a terminal's output to one client (or to all paired
    /// clients), beginning with whatever it has printed so far.
    pub fn watch_terminal(&self, terminal_id: &str, client_id: Option<u64>, buffer: Option<&Mutex<super::ReplayBuffer>>) {
        let locked = buffer.map(|b| b.lock());
        watch_terminal(&self.inner, terminal_id, client_id, locked.as_ref().map(|b| b.bytes.as_slice()), true);
    }

    /// The linked devices that have a live connection right now.
    pub fn connected_device_ids(&self) -> Vec<String> {
        connected_device_ids(&self.inner)
    }

    pub fn send_to_watchers(&self, terminal_id: &str, message: &Value) {
        let Ok(text) = serde_json::to_string(message) else { return };
        for client in self.inner.clients.lock().values() {
            if client.terminals.contains(terminal_id) {
                let _ = client.tx.send(text.clone());
            }
        }
    }

    fn has_watchers(&self, terminal_id: &str) -> bool {
        self.inner.clients.lock().values().any(|c| c.terminals.contains(terminal_id))
    }
}

/// Holding the terminal's buffer lock while the watcher is added is what keeps
/// the replay and the live stream from overlapping or leaving a gap (the reader
/// thread forwards under the same lock).
fn watch_terminal(
    inner: &Inner,
    terminal_id: &str,
    client_id: Option<u64>,
    buffer: Option<&[u8]>,
    replay: bool,
) {
    const REPLAY_CHUNK_BYTES: usize = 256 * 1024;
    let replay_messages: Vec<String> = buffer
        .filter(|data| replay && !data.is_empty())
        .map(|data| {
            data.chunks(REPLAY_CHUNK_BYTES)
                .filter_map(|chunk| {
                    serde_json::to_string(&json!({
                        "type": "terminal_output",
                        "id": new_id(),
                        "terminalId": terminal_id,
                        "encoding": "base64",
                        "data": BASE64.encode(chunk),
                    }))
                    .ok()
                })
                .collect()
        })
        .unwrap_or_default();
    let mut clients = inner.clients.lock();
    for (id, client) in clients.iter_mut() {
        if client.device_id.is_none() || client_id.is_some_and(|c| c != *id) {
            continue;
        }
        if client.terminals.insert(terminal_id.to_string()) {
            for text in &replay_messages {
                let _ = client.tx.send(text.clone());
            }
        }
    }
}

fn connected_device_ids(inner: &Inner) -> Vec<String> {
    let mut ids: Vec<String> = inner.clients.lock().values().filter_map(|c| c.device_id.clone()).collect();
    ids.sort();
    ids.dedup();
    ids
}

fn emit_state(inner: &Inner) {
    let connected = inner.clients.lock().values().filter(|c| c.device_id.is_some()).count();
    let _ = inner.app.emit("portal-state-changed", json!({
        "isListening": inner.listening.load(Ordering::Relaxed),
        "connectedClients": connected,
        "connectedDeviceIds": connected_device_ids(inner),
    }));
}

fn send(inner: &Inner, client_id: u64, message: Value) {
    if let Some(client) = inner.clients.lock().get(&client_id) {
        if let Ok(text) = serde_json::to_string(&message) {
            let _ = client.tx.send(text);
        }
    }
}

async fn serve_client(inner: Arc<Inner>, state: Arc<AppState>, stream: TcpStream, addr: SocketAddr) {
    let _ = stream.set_nodelay(true);
    let ws = match tokio_tungstenite::accept_async(stream).await {
        Ok(ws) => ws,
        Err(e) => {
            log::warn!("[Portal] Handshake with {} failed: {}", addr, e);
            return;
        }
    };
    let client_id = inner.next_client.fetch_add(1, Ordering::Relaxed);
    log::info!("[Portal] Client {} connected from {}", client_id, addr);

    let (mut write, mut read) = ws.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    inner.clients.lock().insert(client_id, Client { tx, device_id: None, terminals: HashSet::new() });

    loop {
        tokio::select! {
            outgoing = rx.recv() => match outgoing {
                Some(text) => {
                    if write.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                // Sender dropped: the portal stopped or this device was unlinked.
                None => {
                    let _ = write.send(Message::Close(None)).await;
                    break;
                }
            },
            incoming = read.next() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    if let Ok(message) = serde_json::from_str::<Value>(&text) {
                        handle_message(&inner, &state, client_id, &message);
                    }
                }
                Some(Ok(Message::Ping(payload))) => {
                    let _ = write.send(Message::Pong(payload)).await;
                }
                Some(Ok(Message::Close(_))) | None => break,
                Some(Err(e)) => {
                    log::info!("[Portal] Client {} socket error: {}", client_id, e);
                    break;
                }
                _ => {}
            },
        }
    }

    let watched = inner.clients.lock().remove(&client_id).map(|c| c.terminals).unwrap_or_default();
    for tid in watched {
        super::release_mobile_terminal(&state, &tid, client_id);
    }
    inner.pending.lock().retain(|_, c| *c != client_id);
    emit_state(&inner);
    log::info!("[Portal] Client {} disconnected", client_id);
}

fn load_config(state: &AppState) -> PortalConfig {
    state.database.lock().get_portal_config().unwrap_or_default()
}

fn handle_message(inner: &Arc<Inner>, state: &Arc<AppState>, client_id: u64, message: &Value) {
    let msg_type = message["type"].as_str().unwrap_or("");
    let str_field = |key: &str| message[key].as_str().unwrap_or("").to_string();

    match msg_type {
        "ping" => {
            send(inner, client_id, json!({ "type": "pong", "id": new_id() }));
            return;
        }

        // First contact: the phone proves it has the passphrase and gets a session token.
        "register_mobile" => {
            let refuse = |error: &str| send(inner, client_id, json!({
                "type": "pair_response",
                "id": new_id(),
                "success": false,
                "error": error,
            }));
            {
                let mut failures = inner.failed_pairings.lock();
                while failures.front().is_some_and(|at| at.elapsed() > FAILED_PAIRING_WINDOW) {
                    failures.pop_front();
                }
                if failures.len() >= MAX_FAILED_PAIRINGS {
                    refuse("Too many wrong passphrases. Wait a minute and try again.");
                    return;
                }
            }

            let mut config = load_config(state);
            let passphrase = str_field("pairingPassphrase");
            let normalized = passphrase.trim().to_lowercase().replace(' ', "-");
            if normalized.is_empty() || normalized != config.pairing_passphrase {
                inner.failed_pairings.lock().push_back(Instant::now());
                refuse("Wrong pairing passphrase");
                return;
            }

            let requested_id = str_field("deviceId");
            let device_id = if requested_id.is_empty() { new_id() } else { requested_id };
            let token = format!("{}{}", new_id(), new_id()).replace('-', "");
            let name = match str_field("deviceName") {
                n if n.is_empty() => "Mobile".to_string(),
                n => n,
            };
            let now = now_ms();
            config.linked_devices.retain(|d| d.id != device_id);
            config.linked_devices.push(LinkedDevice {
                id: device_id.clone(),
                name,
                device_type: "mobile".to_string(),
                paired_at: now,
                last_seen: now,
                session_token: token.clone(),
            });
            let _ = state.database.lock().set_portal_config(&config);
            let _ = inner.app.emit("portal-devices-updated", &config.linked_devices);

            if let Some(client) = inner.clients.lock().get_mut(&client_id) {
                client.device_id = Some(device_id.clone());
            }
            send(inner, client_id, json!({
                "type": "pair_response",
                "id": new_id(),
                "success": true,
                "sessionToken": token,
                "mobileDeviceId": device_id,
                "desktopDeviceId": config.device_id,
                "desktopDeviceName": config.device_name,
            }));
            emit_state(inner);
            return;
        }

        // Later contacts: the saved token stands in for the passphrase.
        "resume_session" => {
            let mut config = load_config(state);
            let token = str_field("sessionToken");
            let device = config.linked_devices.iter_mut()
                .find(|d| !token.is_empty() && d.session_token == token);
            match device {
                Some(device) => {
                    device.last_seen = now_ms();
                    let device_id = device.id.clone();
                    let _ = state.database.lock().set_portal_config(&config);
                    let _ = inner.app.emit("portal-devices-updated", &config.linked_devices);
                    if let Some(client) = inner.clients.lock().get_mut(&client_id) {
                        client.device_id = Some(device_id);
                    }
                    send(inner, client_id, json!({
                        "type": "resume_response",
                        "id": new_id(),
                        "success": true,
                        "desktopDeviceId": config.device_id,
                        "desktopDeviceName": config.device_name,
                    }));
                    emit_state(inner);
                }
                None => send(inner, client_id, json!({
                    "type": "resume_response",
                    "id": new_id(),
                    "success": false,
                    "error": "This device is no longer linked. Pair it again.",
                })),
            }
            return;
        }
        _ => {}
    }

    let authed = inner.clients.lock().get(&client_id).is_some_and(|c| c.device_id.is_some());
    if !authed {
        send(inner, client_id, json!({
            "type": "error",
            "id": new_id(),
            "code": "unauthorized",
            "message": "Pair with this desktop first",
        }));
        return;
    }

    match msg_type {
        "request_status" => {
            send(inner, client_id, status_update(inner, state));
        }

        // Commands run in the frontend: it holds the AI settings and the project store.
        "command" => {
            let id = str_field("id");
            inner.pending.lock().insert(id, client_id);
            let mut forwarded = message.clone();
            forwarded["clientId"] = json!(client_id);
            let _ = inner.app.emit_to("main", "portal-command", forwarded);
        }

        "terminal_input" | "terminal_resize" => {
            let terminal_id = str_field("terminalId");
            if !inner.clients.lock().get(&client_id).is_some_and(|c| c.terminals.contains(&terminal_id)) {
                return;
            }
            let is_reply = message["reply"].as_bool().unwrap_or(false);
            let mut terminals = state.terminals.lock();
            if let Some(terminal) = terminals.get_mut(&terminal_id) {
                if is_reply {
                    if terminal.mobile_controller != Some(client_id) {
                        return;
                    }
                } else if let (Some(cols), Some(rows)) = (message["cols"].as_u64(), message["rows"].as_u64()) {
                    let (Ok(cols), Ok(rows)) = (u16::try_from(cols), u16::try_from(rows)) else { return };
                    if cols < 2 || rows < 1 || terminal.resize((cols, rows)).is_err() {
                        return;
                    }
                    terminal.mobile_controller = Some(client_id);
                }
                if msg_type == "terminal_input" {
                    let data = str_field("data");
                    if message["encoding"] == "base64" {
                        let Ok(bytes) = BASE64.decode(data) else { return };
                        let _ = terminal.writer.write_all(&bytes);
                    } else {
                        let _ = terminal.writer.write_all(data.as_bytes());
                    }
                    let _ = terminal.writer.flush();
                }
            }
        }

        "attach_terminal" => {
            let terminal_id = str_field("terminalId");
            let found = state.terminals.lock().get(&terminal_id).map(|t| (t.output_buffer.clone(), t.current_size));
            // A terminal the phone spawned itself is already streaming to it.
            let replay = message["replay"].as_bool().unwrap_or(true);
            let locked = found.as_ref().map(|(buffer, _)| buffer.lock());
            watch_terminal(inner, &terminal_id, Some(client_id), locked.as_ref().map(|b| b.bytes.as_slice()), replay);
            let mut reply = json!({
                "type": "attach_terminal_response",
                "id": new_id(),
                "terminalId": terminal_id,
                "success": found.is_some(),
            });
            if let Some((_, (cols, rows))) = &found {
                reply["cols"] = json!(cols);
                reply["rows"] = json!(rows);
            }
            if let Some(buffer) = locked.as_ref() {
                reply["alternateScreen"] = json!(buffer.truncated && buffer.modes.alternate);
                reply["mouseModes"] = json!(buffer.modes.mouse_sequence());
            }
            send(inner, client_id, reply);
        }

        "detach_terminal" => {
            let terminal_id = str_field("terminalId");
            if let Some(client) = inner.clients.lock().get_mut(&client_id) {
                client.terminals.remove(&terminal_id);
            }
            super::release_mobile_terminal(state, &terminal_id, client_id);
        }

        "kill_terminal" => {
            let terminal_id = str_field("terminalId");
            for client in inner.clients.lock().values_mut() {
                client.terminals.remove(&terminal_id);
            }
            super::close_terminals(&inner.app, state, [terminal_id]);
        }

        // The frontend owns the project tabs.
        "select_project" => {
            let _ = inner.app.emit("portal-select-project", message);
        }

        _ => log::debug!("[Portal] Unhandled message type: {}", msg_type),
    }
}

fn status_update(inner: &Inner, state: &AppState) -> Value {
    let projects: Vec<ProjectInfo> = state.database.lock()
        .get_all_projects()
        .unwrap_or_default()
        .into_iter()
        .map(|p| ProjectInfo {
            id: p.id,
            name: p.name,
            path: p.path,
            last_opened: p.last_opened,
            folders: p.folders.map(|folders| {
                folders.into_iter()
                    .map(|f| ProjectFolderInfo { id: f.id, name: f.name, path: f.path })
                    .collect()
            }),
        })
        .collect();

    let terminals = super::terminal_list(state);

    let theme = inner.theme.lock().clone();
    json!({
        "type": "status_update",
        "id": new_id(),
        "timestamp": chrono::Utc::now().timestamp_millis(),
        "connectionStatus": "connected",
        "macDesktop": cfg!(target_os = "macos"),
        "projects": projects,
        "activeProjectId": null,
        "terminals": terminals,
        "theme": theme["theme"],
        "customTheme": theme["customTheme"],
    })
}

impl Portal {
    /// Push a fresh status (projects, terminals, theme) to every paired phone.
    pub fn broadcast_status(&self, state: &AppState) {
        let update = status_update(&self.inner, state);
        self.send_message(&update);
    }
}

/// Called from the terminal reader thread for every chunk of output.
/// Bytes travel base64-encoded: a chunk can end in the middle of a UTF-8 sequence.
pub fn forward_terminal_output(portal: &Portal, terminal_id: &str, data: &[u8]) {
    if !portal.has_watchers(terminal_id) {
        return;
    }
    portal.send_to_watchers(terminal_id, &json!({
        "type": "terminal_output",
        "id": new_id(),
        "terminalId": terminal_id,
        "encoding": "base64",
        "data": BASE64.encode(data),
    }));
}
