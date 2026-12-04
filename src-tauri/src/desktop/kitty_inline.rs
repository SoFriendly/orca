//! Rewrites Kitty graphics `t=f` (file) and `t=t` (temp file) APC sequences
//! into inline `t=d` (direct base64) chunks inside the PTY reader thread.
//!
//! Local CLIs like Codex sometimes transmit images via a temp file path on disk
//! instead of inline base64. Neither xterm.js in a WebView nor a remote iPhone
//! over Portal can read those host paths, so translating them into `t=d` chunks
//! before buffering and forwarding makes them work on both desktop and mobile.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const MAX_INLINE_FILE_BYTES: usize = 16 * 1024 * 1024;
const MAX_PATH_APC_BYTES: usize = 8 * 1024;
const CHUNK_RAW_BYTES: usize = 3072; // 4096 base64 chars per Kitty chunk

#[derive(Debug, PartialEq, Eq)]
enum State {
    Normal,
    SawEsc,
    SawEscUnderscore,
    /// Reading `\x1b_G` control header up to `;` or ST.
    Header,
    /// Buffering base64 file path payload for a `t=f` / `t=t` sequence until ST.
    FilePayload { is_temp: bool },
}

pub struct KittyFileInliner {
    state: State,
    buf: Vec<u8>,
    saw_payload_esc: bool,
}

impl KittyFileInliner {
    pub fn new() -> Self {
        Self {
            state: State::Normal,
            buf: Vec::new(),
            saw_payload_esc: false,
        }
    }

    pub fn feed(&mut self, input: &[u8]) -> Vec<u8> {
        // Fast path: common output has no ESC byte while in Normal state.
        if self.state == State::Normal && !input.contains(&0x1b) {
            return input.to_vec();
        }

        let mut out = Vec::with_capacity(input.len());
        for &b in input {
            match self.state {
                State::Normal => {
                    if b == 0x1b {
                        self.state = State::SawEsc;
                    } else {
                        out.push(b);
                    }
                }
                State::SawEsc => {
                    if b == b'_' {
                        self.state = State::SawEscUnderscore;
                    } else if b == 0x1b {
                        out.push(0x1b);
                    } else {
                        out.push(0x1b);
                        out.push(b);
                        self.state = State::Normal;
                    }
                }
                State::SawEscUnderscore => {
                    if b == b'G' {
                        self.buf.clear();
                        self.buf.extend_from_slice(b"\x1b_G");
                        self.saw_payload_esc = false;
                        self.state = State::Header;
                    } else {
                        out.extend_from_slice(b"\x1b_");
                        if b == 0x1b {
                            self.state = State::SawEsc;
                        } else {
                            out.push(b);
                            self.state = State::Normal;
                        }
                    }
                }
                State::Header => {
                    self.buf.push(b);
                    if b == b';' {
                        // Control data ends at `;`. Check if it requests t=f or t=t.
                        let ctrl = &self.buf[3..self.buf.len() - 1];
                        if let Some(is_temp) = file_transmission_kind(ctrl) {
                            self.saw_payload_esc = false;
                            self.state = State::FilePayload { is_temp };
                        } else {
                            out.extend_from_slice(&self.buf);
                            self.buf.clear();
                            self.state = State::Normal;
                        }
                    } else if b == 0x07
                        || (self.saw_payload_esc && b == b'\\')
                        || self.buf.len() > 1024
                    {
                        out.extend_from_slice(&self.buf);
                        self.buf.clear();
                        self.saw_payload_esc = false;
                        self.state = State::Normal;
                    } else {
                        self.saw_payload_esc = b == 0x1b;
                    }
                }
                State::FilePayload { is_temp } => {
                    self.buf.push(b);
                    let ended = (self.saw_payload_esc && b == b'\\') || b == 0x07;
                    if ended {
                        let st_len = if b == b'\\' { 2 } else { 1 };
                        if let Some(rewritten) =
                            rewrite_file_apc(&self.buf[..self.buf.len() - st_len], is_temp)
                        {
                            out.extend_from_slice(&rewritten);
                        } else {
                            out.extend_from_slice(&self.buf);
                        }
                        self.buf.clear();
                        self.saw_payload_esc = false;
                        self.state = State::Normal;
                    } else if self.buf.len() > MAX_PATH_APC_BYTES {
                        out.extend_from_slice(&self.buf);
                        self.buf.clear();
                        self.saw_payload_esc = false;
                        self.state = State::Normal;
                    } else {
                        self.saw_payload_esc = b == 0x1b;
                    }
                }
            }
        }
        out
    }
}

/// Returns `Some(false)` for `t=f`, `Some(true)` for `t=t`, or `None` otherwise.
fn file_transmission_kind(ctrl: &[u8]) -> Option<bool> {
    let text = std::str::from_utf8(ctrl).ok()?;
    let mut kind: Option<bool> = None;
    for part in text.split(',') {
        if let Some((k, v)) = part.split_once('=') {
            match k {
                "t" if v == "f" => kind = Some(false),
                "t" if v == "t" => kind = Some(true),
                // Ignore query/delete commands: only rewrite transmit / transmit+display.
                "a" if v != "t" && v != "T" => return None,
                _ => {}
            }
        }
    }
    kind
}

/// Given `\x1b_G<ctrl>;<b64path>` (without trailing ST), read the file and emit
/// chunked `\x1b_G<rewritten_ctrl>;<b64data>\x1b\\` sequences.
fn rewrite_file_apc(apc_body: &[u8], is_temp: bool) -> Option<Vec<u8>> {
    if !apc_body.starts_with(b"\x1b_G") {
        return None;
    }
    let body = &apc_body[3..];
    let semi = body.iter().position(|&b| b == b';')?;
    let ctrl_str = std::str::from_utf8(&body[..semi]).ok()?;
    let payload_str = std::str::from_utf8(&body[semi + 1..]).ok()?.trim();

    let path_bytes = BASE64.decode(payload_str).ok()?;
    let path_str = std::str::from_utf8(&path_bytes).ok()?;
    let path = Path::new(path_str);

    let mut offset: u64 = 0;
    let mut size_limit: Option<usize> = None;
    let mut kept_params: Vec<String> = Vec::new();
    let mut id_param: Option<String> = None;
    let mut quiet_param: Option<String> = None;

    for part in ctrl_str.split(',') {
        if part.is_empty() {
            continue;
        }
        if let Some((k, v)) = part.split_once('=') {
            match k {
                "t" => kept_params.push("t=d".to_string()),
                "O" => offset = v.parse::<u64>().unwrap_or(0),
                "S" => size_limit = v.parse::<usize>().ok(),
                "m" => {}
                "i" => {
                    id_param = Some(part.to_string());
                    kept_params.push(part.to_string());
                }
                "q" => {
                    quiet_param = Some(part.to_string());
                    kept_params.push(part.to_string());
                }
                _ => kept_params.push(part.to_string()),
            }
        }
    }

    let mut file = File::open(path).ok()?;
    if offset > 0 {
        file.seek(SeekFrom::Start(offset)).ok()?;
    }
    let max_read = size_limit
        .map(|s| s.min(MAX_INLINE_FILE_BYTES))
        .unwrap_or(MAX_INLINE_FILE_BYTES);
    let mut data = Vec::new();
    file.take((max_read + 1) as u64).read_to_end(&mut data).ok()?;
    if data.is_empty() || data.len() > MAX_INLINE_FILE_BYTES {
        return None;
    }

    // Per Kitty spec, `t=t` deletes the temp file after reading if its path contains
    // `tty-graphics-protocol`.
    if is_temp && path_str.contains("tty-graphics-protocol") {
        let _ = std::fs::remove_file(path);
    }

    let first_ctrl = kept_params.join(",");
    let mut cont_parts = Vec::new();
    if let Some(id) = id_param {
        cont_parts.push(id);
    }
    if let Some(q) = quiet_param {
        cont_parts.push(q);
    }
    let cont_prefix = cont_parts.join(",");

    let mut out = Vec::with_capacity(data.len() * 4 / 3 + 256);
    let chunks: Vec<&[u8]> = data.chunks(CHUNK_RAW_BYTES).collect();
    let total = chunks.len();
    for (idx, chunk) in chunks.into_iter().enumerate() {
        let more = if idx + 1 < total { 1 } else { 0 };
        out.extend_from_slice(b"\x1b_G");
        if idx == 0 {
            out.extend_from_slice(first_ctrl.as_bytes());
            if total > 1 {
                out.extend_from_slice(b",m=1");
            }
        } else {
            if !cont_prefix.is_empty() {
                out.extend_from_slice(cont_prefix.as_bytes());
                out.push(b',');
            }
            out.extend_from_slice(if more == 1 { b"m=1" } else { b"m=0" });
        }
        out.push(b';');
        out.extend_from_slice(BASE64.encode(chunk).as_bytes());
        out.extend_from_slice(b"\x1b\\");
    }

    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passthrough_plain_and_direct_kitty() {
        let mut inliner = KittyFileInliner::new();
        assert_eq!(inliner.feed(b"hello world"), b"hello world");
        let direct = b"\x1b_Ga=T,t=d,f=100;AAAA\x1b\\after";
        assert_eq!(inliner.feed(direct), direct);
    }

    #[test]
    fn rewrites_file_transmission_across_split_chunks() {
        let tmp = std::env::temp_dir().join(format!(
            "orca-test-tty-graphics-protocol-{}.bin",
            std::process::id()
        ));
        let raw = vec![0x89, b'P', b'N', b'G', 1, 2, 3, 4];
        std::fs::write(&tmp, &raw).unwrap();
        let b64_path = BASE64.encode(tmp.to_string_lossy().as_bytes());
        let seq = format!("pre\x1b_Ga=T,t=t,f=100,i=7;{}\x1b\\post", b64_path);

        let mut inliner = KittyFileInliner::new();
        let mut combined = Vec::new();
        for piece in seq.as_bytes().chunks(5) {
            combined.extend_from_slice(&inliner.feed(piece));
        }

        let expected = format!("pre\x1b_Ga=T,t=d,f=100,i=7;{}\x1b\\post", BASE64.encode(&raw));
        assert_eq!(String::from_utf8(combined).unwrap(), expected);
        assert!(!tmp.exists(), "temp file with tty-graphics-protocol should be deleted");
    }
}
