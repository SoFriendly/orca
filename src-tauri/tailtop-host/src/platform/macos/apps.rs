use crate::types::Application;
use anyhow::{Context, Result, bail};
use std::fs;
use std::io::BufReader;
use std::path::{Path, PathBuf};

// Subdirectories (Utilities, vendor folders like Adobe's) are covered by the
// depth-1 scan.
const SYSTEM_APP_DIRS: &[&str] = &["/Applications", "/System/Applications"];

pub fn installed_applications() -> Vec<Application> {
    let mut dirs: Vec<PathBuf> = SYSTEM_APP_DIRS.iter().map(PathBuf::from).collect();
    if let Some(user) = directories::UserDirs::new() {
        dirs.push(user.home_dir().join("Applications"));
    }
    let mut applications = Vec::new();
    for dir in dirs {
        scan_directory(&dir, 1, &mut applications);
    }
    applications.sort_by_key(|application| application.name.to_lowercase());
    applications
        .dedup_by(|a, b| !a.application_id.is_empty() && a.application_id == b.application_id);
    applications
}

/// The Dock stores recent applications and pinned tiles separately, in display order.
pub fn dock_applications() -> Result<Vec<Application>> {
    use objc2_foundation::{NSString, NSURL};
    use std::collections::HashSet;

    let prefs = directories::UserDirs::new()
        .context("Home folder unavailable")?
        .home_dir()
        .join("Library/Preferences/com.apple.dock.plist");
    if !prefs.exists() {
        return Ok(Vec::new());
    }
    let dock = plist::Value::from_file(prefs)?;
    let Some(prefs) = dock.as_dictionary() else {
        return Ok(Vec::new());
    };
    let mut seen = HashSet::new();
    let mut apps = Vec::new();
    for group in ["recent-apps", "persistent-apps"] {
        for tile in prefs
            .get(group)
            .and_then(plist::Value::as_array)
            .into_iter()
            .flatten()
        {
            let url = tile
                .as_dictionary()
                .and_then(|d| d.get("tile-data"))
                .and_then(plist::Value::as_dictionary)
                .and_then(|d| d.get("file-data"))
                .and_then(plist::Value::as_dictionary)
                .and_then(|d| d.get("_CFURLString"))
                .and_then(plist::Value::as_string);
            let Some(url) = url.and_then(|s| NSURL::URLWithString(&NSString::from_str(s))) else {
                continue;
            };
            if !url.isFileURL() {
                continue;
            }
            let Some(path) = url.path().map(|p| PathBuf::from(p.to_string())) else {
                continue;
            };
            if path.extension().and_then(|s| s.to_str()) != Some("app") {
                continue;
            }
            if let Some(app) = application_from_bundle(&path)
                && !app.application_id.is_empty()
                && seen.insert(app.application_id.clone())
            {
                apps.push(app);
            }
        }
    }
    Ok(apps)
}

/// Collects .app bundles in `dir`, descending `depth` levels into plain
/// subdirectories — vendors like Adobe install as
/// /Applications/Adobe Photoshop 2025/Adobe Photoshop 2025.app.
fn scan_directory(dir: &Path, depth: u32, applications: &mut Vec<Application>) {
    let Ok(read) = fs::read_dir(dir) else {
        return;
    };
    for entry in read.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("app") {
            if let Some(application) = application_from_bundle(&path) {
                applications.push(application);
            }
        } else if depth > 0 && path.is_dir() {
            scan_directory(&path, depth - 1, applications);
        }
    }
}

fn application_from_bundle(bundle: &Path) -> Option<Application> {
    let info = plist::Value::from_file(bundle.join("Contents/Info.plist")).ok()?;
    let info = info.as_dictionary()?;
    let string = |key: &str| {
        info.get(key)
            .and_then(|value| value.as_string())
            .map(str::to_owned)
    };
    let name = string("CFBundleDisplayName")
        .or_else(|| string("CFBundleName"))
        .or_else(|| Some(bundle.file_stem()?.to_string_lossy().into_owned()))?;
    Some(Application {
        application_id: string("CFBundleIdentifier").unwrap_or_default(),
        name,
        icon_png: icon_png(bundle, string("CFBundleIconFile")).unwrap_or_default(),
    })
}

/// Extracts the bundle icon as a small PNG. Prefers ~128px renditions to keep
/// the applications response compact.
fn icon_png(bundle: &Path, declared_icon: Option<String>) -> Option<Vec<u8>> {
    let resources = bundle.join("Contents/Resources");
    let icns_path = declared_icon
        .map(|mut name| {
            if !name.ends_with(".icns") {
                name.push_str(".icns");
            }
            resources.join(name)
        })
        .filter(|path| path.is_file())
        .or_else(|| first_icns_in(&resources))?;
    let family = icns::IconFamily::read(BufReader::new(fs::File::open(icns_path).ok()?)).ok()?;
    let mut available = family.available_icons();
    available.sort_by_key(|ty| ty.pixel_width());
    let icon_type = available
        .iter()
        .find(|ty| (96..=256).contains(&ty.pixel_width()))
        .or_else(|| available.last())?;
    let image = family.get_icon_with_type(*icon_type).ok()?;
    let mut png = Vec::new();
    image.write_png(&mut png).ok()?;
    Some(png)
}

fn first_icns_in(resources: &Path) -> Option<PathBuf> {
    fs::read_dir(resources)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .find(|path| path.extension().and_then(|e| e.to_str()) == Some("icns"))
}

pub fn launch(application_id: &str) -> Result<()> {
    if application_id.is_empty() {
        bail!("INVALID_APPLICATION");
    }
    let status = std::process::Command::new("open")
        .args(["-b", application_id])
        .status()
        .context("running open failed")?;
    if !status.success() {
        bail!("LAUNCH_FAILED: open exited with {status}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::installed_applications;

    /// Environment-dependent smoke test; run with --ignored on a real Mac.
    #[test]
    #[ignore]
    fn scans_installed_applications_on_this_machine() {
        let applications = installed_applications();
        println!("found {} applications", applications.len());
        for application in &applications {
            println!(
                "{} ({}) icon={}B",
                application.name,
                application.application_id,
                application.icon_png.len()
            );
        }
        assert!(!applications.is_empty());
    }
}
