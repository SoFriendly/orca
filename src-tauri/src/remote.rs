//! The phone's side of the Remote Portal: one WebSocket to a desktop Orca.
//!
//! The socket lives here rather than in the webview so it is an ordinary TCP
//! connection, free of the webview's rules about plain `ws://` URLs. The
//! protocol itself (pairing, commands, terminals) is spoken by the frontend;
//! this only moves JSON in both directions and reports when the link drops.

use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::mpsc;
use tokio::time::{interval, timeout, Instant};
use tokio_tungstenite::tungstenite::{self, Message};
use tokio_tungstenite::connect_async;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const PING_EVERY: Duration = Duration::from_secs(15);
/// No traffic at all (not even a pong) for this long means the link is dead.
const DEAD_AFTER: Duration = Duration::from_secs(40);

#[derive(Default)]
pub struct Remote {
    tx: Mutex<Option<mpsc::UnboundedSender<String>>>,
    /// Bumped on every connect and disconnect; a socket whose number is stale
    /// must not report itself closed over a newer one.
    generation: AtomicU64,
}

pub type RemoteState = Arc<Remote>;

/// Open the socket. Resolves with the connection's generation once the WebSocket
/// handshake is done; `remote-message` and `remote-closed` events follow.
#[tauri::command]
pub async fn remote_connect(
    host: String,
    port: u16,
    app: AppHandle,
    state: State<'_, RemoteState>,
) -> Result<u64, String> {
    let host = host.trim().to_string();
    if host.is_empty() {
        return Err("Enter the desktop's Tailscale address".to_string());
    }
    // A bare IPv6 address needs brackets in a URL.
    let authority = if host.contains(':') && !host.starts_with('[') {
        format!("[{}]:{}", host, port)
    } else {
        format!("{}:{}", host, port)
    };
    let url = format!("ws://{}/ws", authority);

    let remote: RemoteState = state.inner().clone();
    let generation = remote.generation.fetch_add(1, Ordering::SeqCst) + 1;
    *remote.tx.lock() = None;

    let (ws, _) = match timeout(CONNECT_TIMEOUT, connect_async(&url)).await {
        Ok(Ok(ok)) => ok,
        Ok(Err(e)) => return Err(connect_error(&host, &e)),
        Err(_) => {
            return Err(format!(
                "Timed out reaching {}. Is Tailscale connected on both devices?",
                authority
            ))
        }
    };
    // Disconnected or reconnected while the handshake was in flight.
    if remote.generation.load(Ordering::SeqCst) != generation {
        return Err("Connection cancelled".to_string());
    }

    let (mut write, mut read) = ws.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    *remote.tx.lock() = Some(tx);

    tauri::async_runtime::spawn(async move {
        let mut ping = interval(PING_EVERY);
        let mut last_heard = Instant::now();
        let reason = loop {
            tokio::select! {
                outgoing = rx.recv() => match outgoing {
                    Some(text) => {
                        if write.send(Message::Text(text.into())).await.is_err() {
                            break "send failed";
                        }
                    }
                    None => {
                        let _ = write.send(Message::Close(None)).await;
                        break "closed";
                    }
                },
                incoming = read.next() => match incoming {
                    Some(Ok(Message::Text(text))) => {
                        last_heard = Instant::now();
                        if let Ok(message) = serde_json::from_str::<Value>(&text) {
                            let _ = app.emit("remote-message", message);
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break "closed by desktop",
                    Some(Ok(_)) => last_heard = Instant::now(),
                    Some(Err(_)) => break "connection lost",
                },
                _ = ping.tick() => {
                    if last_heard.elapsed() > DEAD_AFTER {
                        break "connection timed out";
                    }
                    if write.send(Message::Ping(Vec::new().into())).await.is_err() {
                        break "connection lost";
                    }
                }
            }
        };
        if remote.generation.load(Ordering::SeqCst) == generation {
            *remote.tx.lock() = None;
            let _ = app.emit("remote-closed", json!({ "generation": generation, "reason": reason }));
        }
    });

    Ok(generation)
}

/// Say what a person can do about a failed connection, not what the socket said.
fn connect_error(host: &str, error: &tungstenite::Error) -> String {
    use std::io::ErrorKind;
    match error {
        tungstenite::Error::Io(io) if io.kind() == ErrorKind::ConnectionRefused => format!(
            "Reached {}, but Orca isn't answering there. Open Orca on that computer and check Remote Portal is on.",
            host
        ),
        tungstenite::Error::Io(_) => format!(
            "Could not reach {}. Check that Tailscale is connected on this phone and on the computer.",
            host
        ),
        other => format!("Could not connect to {}: {}", host, other),
    }
}

#[tauri::command]
pub fn remote_send(message: Value, state: State<'_, RemoteState>) -> Result<(), String> {
    let text = serde_json::to_string(&message).map_err(|e| e.to_string())?;
    match state.tx.lock().as_ref() {
        Some(tx) => tx.send(text).map_err(|_| "Not connected".to_string()),
        None => Err("Not connected".to_string()),
    }
}

/// Close the socket on purpose; no `remote-closed` event is sent for it.
#[tauri::command]
pub fn remote_disconnect(state: State<'_, RemoteState>) {
    state.generation.fetch_add(1, Ordering::SeqCst);
    *state.tx.lock() = None;
}

#[tauri::command]
pub fn remote_is_connected(state: State<'_, RemoteState>) -> bool {
    state.tx.lock().as_ref().is_some_and(|tx| !tx.is_closed())
}
