use crate::types::{DirEntry, DirectoryListing, FileChunk, FileOp};
use anyhow::{Context, Result, anyhow, bail};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Keeps one chunk comfortably inside the 12 MiB response frame limit.
const MAX_CHUNK: u32 = 4 * 1024 * 1024;

fn home_dir() -> Result<PathBuf> {
    directories::UserDirs::new()
        .map(|dirs| dirs.home_dir().to_path_buf())
        .ok_or_else(|| anyhow!("NO_HOME_DIRECTORY"))
}

pub fn resolve_path(raw: &str) -> Result<PathBuf> {
    if raw.is_empty() || raw == "~" {
        return home_dir();
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        return Ok(home_dir()?.join(rest));
    }
    Ok(PathBuf::from(raw))
}

pub fn list_directory(raw: &str) -> Result<DirectoryListing> {
    let dir = resolve_path(raw)?;
    let mut entries = Vec::new();
    for entry in fs::read_dir(&dir).with_context(|| format!("read {}", dir.display()))? {
        let Ok(entry) = entry else { continue };
        let Ok(metadata) = fs::metadata(entry.path()).or_else(|_| entry.metadata()) else {
            continue;
        };
        let modified_at_millis = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or_default();
        entries.push(DirEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            is_directory: metadata.is_dir(),
            size: metadata.len(),
            modified_at_millis,
        });
    }
    entries.sort_by(|a, b| {
        b.is_directory
            .cmp(&a.is_directory)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(DirectoryListing {
        path: dir.to_string_lossy().into_owned(),
        entries,
    })
}

pub fn file_operation(op: FileOp, raw_path: &str, raw_destination: &str) -> Result<()> {
    let path = resolve_path(raw_path)?;
    use objc2_foundation::{NSFileManager, NSString, NSURL};
    let manager = NSFileManager::defaultManager();
    let ns = |p: &Path| NSString::from_str(&p.to_string_lossy());
    match op {
        FileOp::Rename => {
            let destination = resolve_path(raw_destination)?;
            if destination.exists() {
                bail!("DESTINATION_EXISTS");
            }
            manager
                .moveItemAtPath_toPath_error(&ns(&path), &ns(&destination))
                .map_err(|e| anyhow!("{e}"))?;
        }
        FileOp::Move => {
            let target = unique_target(&target_in(&path, raw_destination)?);
            manager
                .moveItemAtPath_toPath_error(&ns(&path), &ns(&target))
                .map_err(|e| anyhow!("{e}"))?;
        }
        FileOp::Copy => {
            let target = unique_target(&target_in(&path, raw_destination)?);
            if path.is_dir()
                && target
                    .parent()
                    .ok_or_else(|| anyhow!("Invalid destination"))?
                    .canonicalize()?
                    .starts_with(path.canonicalize()?)
            {
                bail!("Cannot copy a folder inside itself");
            }
            manager
                .copyItemAtPath_toPath_error(&ns(&path), &ns(&target))
                .map_err(|e| anyhow!("{e}"))?;
        }
        FileOp::Delete => manager
            .trashItemAtURL_resultingItemURL_error(&NSURL::fileURLWithPath(&ns(&path)), None)
            .map_err(|e| anyhow!("{e}"))?,
        FileOp::Mkdir => fs::create_dir_all(&path).context("mkdir failed")?,
        FileOp::Open => open_on_host(&path)?,
        FileOp::Unspecified => bail!("INVALID_OPERATION"),
    }
    Ok(())
}

pub fn read_file(raw: &str, offset: u64, max_length: u32) -> Result<FileChunk> {
    let path = resolve_path(raw)?;
    let mut file = fs::File::open(&path).with_context(|| format!("open {}", path.display()))?;
    let total_size = file.metadata().context("stat failed")?.len();
    let length = max_length.clamp(1, MAX_CHUNK) as usize;
    file.seek(SeekFrom::Start(offset)).context("seek failed")?;
    let mut data = vec![0u8; length];
    let mut filled = 0;
    while filled < length {
        let read = file.read(&mut data[filled..]).context("read failed")?;
        if read == 0 {
            break;
        }
        filled += read;
    }
    data.truncate(filled);
    Ok(FileChunk {
        path: path.to_string_lossy().into_owned(),
        offset,
        total_size,
        eof: offset + filled as u64 >= total_size,
        data,
    })
}

fn target_in(source: &Path, raw_destination: &str) -> Result<PathBuf> {
    let name = source
        .file_name()
        .ok_or_else(|| anyhow!("INVALID_PATH"))?
        .to_owned();
    Ok(resolve_path(raw_destination)?.join(name))
}

fn unique_target(target: &Path) -> PathBuf {
    if !target.exists() {
        return target.to_path_buf();
    }
    let stem = target
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let extension = target
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    let parent = target.parent().unwrap_or_else(|| Path::new("/"));
    (2..)
        .map(|n| parent.join(format!("{stem} {n}{extension}")))
        .find(|candidate| !candidate.exists())
        .expect("an unused name exists")
}

#[cfg(target_os = "macos")]
fn open_on_host(path: &Path) -> Result<()> {
    let status = std::process::Command::new("open")
        .arg(path)
        .status()
        .context("open failed")?;
    if !status.success() {
        bail!("OPEN_FAILED");
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn open_on_host(_path: &Path) -> Result<()> {
    bail!("OPEN_UNSUPPORTED");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_directories_first_then_names() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("beta.txt"), b"b").unwrap();
        fs::create_dir(dir.path().join("zeta")).unwrap();
        fs::write(dir.path().join("Alpha.txt"), b"a").unwrap();
        let listing = list_directory(dir.path().to_str().unwrap()).unwrap();
        let names: Vec<_> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["zeta", "Alpha.txt", "beta.txt"]);
        assert!(listing.entries[0].is_directory);
    }

    #[test]
    fn renames_moves_and_copies() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("note.txt");
        fs::write(&file, b"hello").unwrap();
        let renamed = dir.path().join("renamed.txt");
        file_operation(
            FileOp::Rename,
            file.to_str().unwrap(),
            renamed.to_str().unwrap(),
        )
        .unwrap();
        assert!(renamed.exists());

        let sub = dir.path().join("sub");
        fs::create_dir(&sub).unwrap();
        file_operation(
            FileOp::Copy,
            renamed.to_str().unwrap(),
            sub.to_str().unwrap(),
        )
        .unwrap();
        assert!(sub.join("renamed.txt").exists());
        assert!(renamed.exists());

        file_operation(
            FileOp::Move,
            renamed.to_str().unwrap(),
            sub.to_str().unwrap(),
        )
        .unwrap();
        assert!(!renamed.exists());
        // The copy already took the name, so the move gets a suffixed one.
        assert!(sub.join("renamed 2.txt").exists());
    }

    #[test]
    fn copies_directories_recursively() {
        let dir = tempfile::tempdir().unwrap();
        let tree = dir.path().join("tree");
        fs::create_dir_all(tree.join("inner")).unwrap();
        fs::write(tree.join("inner/deep.txt"), b"x").unwrap();
        let out = dir.path().join("out");
        fs::create_dir(&out).unwrap();
        file_operation(FileOp::Copy, tree.to_str().unwrap(), out.to_str().unwrap()).unwrap();
        assert!(out.join("tree/inner/deep.txt").exists());
    }

    #[test]
    fn reads_files_in_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("data.bin");
        fs::write(&file, vec![7u8; 10]).unwrap();
        let first = read_file(file.to_str().unwrap(), 0, 4).unwrap();
        assert_eq!(first.data.len(), 4);
        assert_eq!(first.total_size, 10);
        assert!(!first.eof);
        let last = read_file(file.to_str().unwrap(), 8, 4).unwrap();
        assert_eq!(last.data.len(), 2);
        assert!(last.eof);
    }

    #[test]
    fn mkdir_creates_nested_directories() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("a/b/c");
        file_operation(FileOp::Mkdir, nested.to_str().unwrap(), "").unwrap();
        assert!(nested.is_dir());
    }
}
