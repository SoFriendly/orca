use anstyle_parse::{Params, Parser, Perform};

#[derive(Default)]
pub(super) struct ReplayBuffer {
    pub bytes: Vec<u8>,
    pub truncated: bool,
    parser: Parser,
    pub modes: Modes,
}

impl ReplayBuffer {
    pub fn append(&mut self, chunk: &[u8]) {
        for &byte in chunk {
            self.parser.advance(&mut self.modes, byte);
        }
        self.bytes.extend_from_slice(chunk);
        let excess = self.bytes.len().saturating_sub(super::MAX_OUTPUT_BUFFER_SIZE);
        self.truncated |= excess > 0;
        self.bytes.drain(..excess);
    }
}

// These DEC modes determine whether a swipe scrolls local history, sends
// cursor keys, or reports a wheel to the running program.
#[derive(Default)]
pub(super) struct Modes {
    pub alternate: bool,
    pub title: String,
    protocol: Option<u16>,
    encoding: Option<u16>,
}

impl Modes {
    pub fn mouse_sequence(&self) -> String {
        let mode = |value: Option<u16>, reset| match value {
            Some(n) => format!("\x1b[?{n}h"),
            None => format!("\x1b[?{reset}l"),
        };
        mode(self.protocol, 1000) + &mode(self.encoding, 1006)
    }
}

impl Perform for Modes {
    fn osc_dispatch(&mut self, params: &[&[u8]], _: bool) {
        if let [b"0" | b"2", title] = params {
            self.title = String::from_utf8_lossy(title).into_owned();
        }
    }

    fn csi_dispatch(&mut self, params: &Params, prefix: &[u8], ignore: bool, action: u8) {
        if ignore || prefix != b"?" || !matches!(action, b'h' | b'l') {
            return;
        }
        let enabled = action == b'h';
        for param in params {
            match param {
                [47 | 1047 | 1049] => self.alternate = enabled,
                [n @ (9 | 1000 | 1002 | 1003)] => self.protocol = enabled.then_some(*n),
                [n @ (1006 | 1016)] => self.encoding = enabled.then_some(*n),
                _ => {}
            }
        }
    }

    fn esc_dispatch(&mut self, intermediates: &[u8], ignore: bool, byte: u8) {
        if !ignore && intermediates.is_empty() && byte == b'c' {
            *self = Self::default();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attach_recovers_scroll_modes_after_startup_is_evicted() {
        let mut buffer = ReplayBuffer::default();
        buffer.append(b"\x1b[?1049;1003;10");
        buffer.append(b"06h");
        buffer.append(&vec![b'x'; super::super::MAX_OUTPUT_BUFFER_SIZE]);
        assert!(buffer.bytes.iter().all(|b| *b == b'x'));
        assert!(buffer.modes.alternate);
        assert_eq!(buffer.modes.mouse_sequence(), "\x1b[?1003h\x1b[?1006h");
        buffer.append(b"\x1b[?1049;1003;1006l");
        assert!(!buffer.modes.alternate);
        assert_eq!(buffer.modes.mouse_sequence(), "\x1b[?1000l\x1b[?1006l");
    }
}
