use pulldown_cmark::{Event, Parser, Tag, TagEnd};
use rusqlite::{params, Connection, OpenFlags};
use serde_json::Value;
use std::{
    collections::BTreeSet,
    fs::File,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

fn links(markdown: &str, label: &str, cwd: &Path, results: &mut BTreeSet<PathBuf>) {
    let mut link = None;
    let mut text = String::new();
    for event in Parser::new(markdown) {
        match event {
            Event::Start(Tag::Link { dest_url, .. }) => {
                link = Some(dest_url);
                text.clear();
            }
            Event::Text(s) | Event::Code(s) if link.is_some() => text.push_str(&s),
            Event::SoftBreak | Event::HardBreak if link.is_some() => text.push(' '),
            Event::End(TagEnd::Link) => {
                let Some(url) = link.take() else { continue };
                if !text.split_whitespace().eq(label.split_whitespace()) {
                    continue;
                }
                let path = if url.starts_with("file://") {
                    tauri::Url::parse(&url)
                        .ok()
                        .and_then(|u| u.to_file_path().ok())
                } else if url.contains("://") || url.starts_with('#') || url.starts_with("mailto:")
                {
                    None
                } else {
                    let dest = url.split_once("#L").map_or(url.as_ref(), |(p, _)| p);
                    Some(cwd.join(dest))
                };
                if let Some(path) = path {
                    results.insert(path);
                }
            }
            _ => {}
        }
    }
}

fn transcript(cwd: &Path, title: &str) -> Result<File, String> {
    let home = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|dir| dir.join(".codex")))
        .ok_or("Codex home is unavailable")?;
    let title = title
        .trim_start_matches(|c: char| ('\u{2800}'..='\u{28ff}').contains(&c) || c.is_whitespace());
    let name = title.rsplit_once(" | ").map_or(title, |(name, _)| name);
    if name.is_empty() {
        return Err("The active Codex conversation could not be identified.".into());
    }
    let db = Connection::open_with_flags(
        home.join("state_5.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|e| e.to_string())?;
    let mut query = db
        .prepare(
            "SELECT rollout_path FROM threads WHERE cwd = ?1 AND (name = ?2 OR title = ?2) LIMIT 2",
        )
        .map_err(|e| e.to_string())?;
    let paths = query
        .query_map(params![cwd.to_string_lossy(), name], |row| {
            row.get::<_, String>(0)
        })
        .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
        .map_err(|e| e.to_string())?;
    let [path] = paths.as_slice() else {
        return Err("Could not identify a unique Codex conversation for this terminal.".into());
    };
    File::open(path).map_err(|e| e.to_string())
}

pub(super) fn resolve(cwd: &Path, title: &str, label: &str) -> Result<Vec<PathBuf>, String> {
    let mut reader = BufReader::new(transcript(cwd, title)?);
    let mut results = BTreeSet::new();
    let mut line = String::new();
    while reader.read_line(&mut line).map_err(|e| e.to_string())? > 0 {
        if line.contains("response_item") && line.contains("output_text") {
            if let Ok(item) = serde_json::from_str::<Value>(&line) {
                let message = &item["payload"];
                if item["type"] == "response_item"
                    && message["type"] == "message"
                    && message["role"] == "assistant"
                {
                    for part in message["content"].as_array().into_iter().flatten() {
                        if part["type"] == "output_text" {
                            if let Some(md) = part["text"].as_str() {
                                links(md, label, cwd, &mut results);
                            }
                        }
                    }
                }
            }
        }
        line.clear();
    }
    Ok(results.into_iter().collect())
}

// Read backwards by byte offset. A reconnect or a long tool call never forces the
// phone to download a whole rollout, and new turns do not shift older pages.
pub(super) fn history(cwd: &Path, title: &str, before: Option<u64>) -> Result<Value, String> {
    history_page(transcript(cwd, title)?, before)
}

fn history_page(mut file: File, before: Option<u64>) -> Result<Value, String> {
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    let mut pos = before.unwrap_or(len).min(len);
    let mut end = pos;
    let mut carry = Vec::new();
    let mut messages = Vec::new();
    while pos > 0 {
        let start = pos.saturating_sub(64 * 1024);
        let mut chunk = vec![0; (pos - start) as usize];
        file.seek(SeekFrom::Start(start))
            .and_then(|_| file.read_exact(&mut chunk))
            .map_err(|e| e.to_string())?;
        for (i, &b) in chunk.iter().enumerate().rev() {
            if b != b'\n' {
                carry.push(b);
                continue;
            }
            let line_start = start + i as u64 + 1;
            if line_start < end {
                carry.reverse();
                if let Some(message) = conversation_message(&carry) {
                    messages.push(message);
                }
                carry.clear();
            }
            end = line_start - 1;
            if messages.len() == 18 {
                messages.reverse();
                return Ok(serde_json::json!({"messages":messages,"before":line_start}));
            }
        }
        pos = start;
    }
    carry.reverse();
    if let Some(message) = conversation_message(&carry) {
        messages.push(message);
    }
    messages.reverse();
    Ok(serde_json::json!({"messages":messages,"before":null}))
}

fn conversation_message(line: &[u8]) -> Option<Value> {
    let item = serde_json::from_slice::<Value>(line).ok()?;
    let message = &item["payload"];
    if item["type"] != "event_msg" {
        return None;
    }
    if message["type"] == "user_message" || message["type"] == "agent_message" {
        let role = if message["type"] == "user_message" {
            "user"
        } else {
            "assistant"
        };
        return message["message"]
            .as_str()
            .map(|text| serde_json::json!({"role":role,"text":text}));
    }
    if message["type"] == "item_completed" {
        let entry = &message["item"];
        let role = match entry["type"].as_str()? {
            "UserMessage" => "user",
            "AgentMessage" => "assistant",
            _ => return None,
        };
        let text = entry["content"]
            .as_array()?
            .iter()
            .filter_map(|p| {
                p["text"]
                    .as_str()
                    .map(str::to_owned)
                    .or_else(|| match p["type"].as_str()? {
                        "local_image" => p["path"].as_str().map(|p| format!("[Image](<{p}>)")),
                        "image" => Some("[Image attachment]".to_string()),
                        _ => None,
                    })
            })
            .collect::<Vec<_>>()
            .join("\n");
        if !text.is_empty() {
            return Some(serde_json::json!({"role":role,"text":text}));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resolves_display_text_and_keeps_ambiguous_destinations_separate() {
        let mut paths = BTreeSet::new();
        links("[Revised **colour** booklet](</external/A Book.pdf>) [Revised colour booklet](second.pdf) [Revised colour booklet](https://example.org) [Other](third.pdf)", "Revised colour booklet", Path::new("/repo"), &mut paths);
        assert_eq!(
            paths,
            [
                PathBuf::from("/external/A Book.pdf"),
                PathBuf::from("/repo/second.pdf")
            ]
            .into()
        );
    }
    #[test]
    fn paginates_to_the_first_turn_across_long_terminal_output() {
        use std::io::Write;
        let path =
            std::env::temp_dir().join(format!("tailtop-history-{}.jsonl", uuid::Uuid::new_v4()));
        let mut file = File::create(&path).unwrap();
        for number in 0..42 {
            writeln!(file, "{}", serde_json::json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":number.to_string()}]}}})).unwrap();
            if number == 20 {
                writeln!(
                    file,
                    "{}",
                    serde_json::json!({"type":"tool_output","data":"x".repeat(640 * 1024)})
                )
                .unwrap();
            }
        }
        drop(file);
        let mut before = None;
        let mut turns = vec![];
        loop {
            let page = history_page(File::open(&path).unwrap(), before).unwrap();
            let mut page_turns: Vec<_> = page["messages"]
                .as_array()
                .unwrap()
                .iter()
                .map(|m| m["text"].as_str().unwrap().parse::<i32>().unwrap())
                .collect();
            page_turns.append(&mut turns);
            turns = page_turns;
            before = page["before"].as_u64();
            if before.is_none() {
                break;
            }
        }
        std::fs::remove_file(path).unwrap();
        assert_eq!(turns, (0..42).collect::<Vec<_>>());
    }
}
