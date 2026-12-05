use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Serialize)]
pub struct Window {
    #[serde(skip)]
    pub owner_pid: Option<i32>,
    pub id: u64,
    pub application_id: String,
    pub application_name: String,
    pub title: String,
    pub frame: Option<Rect>,
    pub visible: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct Application {
    pub application_id: String,
    pub name: String,
    pub icon_png: Vec<u8>,
}

#[derive(Clone, Debug, Serialize)]
pub struct DirEntry {
    pub name: String,
    pub is_directory: bool,
    pub size: u64,
    pub modified_at_millis: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct DirectoryListing {
    pub path: String,
    pub entries: Vec<DirEntry>,
}

#[derive(Clone, Debug, Serialize)]
pub struct FileChunk {
    pub path: String,
    pub offset: u64,
    pub total_size: u64,
    pub data: Vec<u8>,
    pub eof: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileOp {
    Unspecified,
    Rename,
    Move,
    Copy,
    Delete,
    Mkdir,
    Open,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Key {
    Unspecified,
    Backspace,
    Return,
    Tab,
    Escape,
    Left,
    Right,
    Up,
    Down,
    Delete,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Modifier {
    Unspecified,
    Command,
    Control,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MouseButton {
    Unspecified,
    Left,
    Right,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PointerPhase {
    Unspecified,
    Down,
    Move,
    Up,
}
