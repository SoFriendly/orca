use base64::{engine::general_purpose::STANDARD, Engine};
use parking_lot::Mutex;
use std::{
    collections::HashMap,
    io::Write,
    path::{Path, PathBuf},
};
use tauri::Manager;
use tempfile::NamedTempFile;

#[derive(Default)]
pub struct Downloads(Mutex<HashMap<String, (NamedTempFile, PathBuf, u64)>>);

#[tauri::command]
pub fn save_mobile_download(
    app: tauri::AppHandle,
    state: tauri::State<Downloads>,
    id: String,
    name: String,
    offset: u64,
    data: Option<String>,
    done: bool,
) -> Result<Option<String>, String> {
    let mut active = state.0.lock();
    let Some(data) = data else {
        active.remove(&id);
        return Ok(None);
    };
    if name.is_empty() || Path::new(&name).file_name().and_then(|s| s.to_str()) != Some(&name) {
        return Err("Invalid download name".into());
    }
    if offset == 0 && !active.contains_key(&id) {
        let dir = app
            .path()
            .document_dir()
            .map_err(|e| e.to_string())?
            .join("Downloads");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        active.insert(
            id.clone(),
            (
                NamedTempFile::new_in(&dir).map_err(|e| e.to_string())?,
                dir.join(&name),
                0,
            ),
        );
    }
    let (tmp, _, written) = active.get_mut(&id).ok_or("Download expired")?;
    if offset != *written {
        return Err("Download position changed".into());
    }
    let bytes = STANDARD.decode(data).map_err(|e| e.to_string())?;
    tmp.write_all(&bytes).map_err(|e| e.to_string())?;
    *written += bytes.len() as u64;
    if !done {
        return Ok(None);
    }
    let (mut tmp, path, _) = active.remove(&id).ok_or("Download expired")?;
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    let extension = path
        .extension()
        .map(|s| format!(".{}", s.to_string_lossy()))
        .unwrap_or_default();
    for n in 1.. {
        let target = if n == 1 {
            path.clone()
        } else {
            path.with_file_name(format!("{stem} {n}{extension}"))
        };
        match tmp.persist_noclobber(&target) {
            Ok(_) => {
                return Ok(Some(
                    target
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                ))
            }
            Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => tmp = e.file,
            Err(e) => return Err(e.to_string()),
        }
    }
    unreachable!()
}
