mod apps;
pub use apps::dock_applications;
pub use core_graphics::access::ScreenCaptureAccess;

use crate::platform::{CapturedFrame, PlatformHost};
use crate::types::{Application, Key, Modifier, MouseButton, PointerPhase, Rect, Window};
use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use core_foundation::array::CFArray;
use core_foundation::base::{CFType, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::string::{CFString, CFStringRef};
use core_graphics::event::{
    CGEvent, CGEventFlags, CGEventTapLocation, CGEventType, CGMouseButton, ScrollEventUnit,
};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use core_graphics::geometry::{CGPoint, CGRect, CGSize};
use core_graphics::window::{
    create_image, kCGWindowImageBoundsIgnoreFraming, kCGWindowImageShouldBeOpaque,
    kCGWindowListOptionIncludingWindow,
};
use image::{ColorType, codecs::jpeg::JpegEncoder};
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
use screencapturekit::prelude::*;
use std::ffi::c_void;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::ptr;
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, Instant};
use tracing::warn;

static CORE_GRAPHICS_INIT: Once = Once::new();

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> u8;
    fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> u8;
    static kAXTrustedCheckOptionPrompt: CFStringRef;
    fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
    fn AXUIElementCopyAttributeValue(
        element: CFTypeRef,
        attribute: CFStringRef,
        value: *mut CFTypeRef,
    ) -> i32;
    fn AXUIElementPerformAction(element: CFTypeRef, action: CFStringRef) -> i32;
    fn AXUIElementSetAttributeValue(
        element: CFTypeRef,
        attribute: CFStringRef,
        value: CFTypeRef,
    ) -> i32;
    fn AXValueGetValue(value: CFTypeRef, value_type: u32, value_ptr: *mut c_void) -> u8;
}

fn ax_set_bool(element: CFTypeRef, name: &str, value: bool) -> i32 {
    let attribute = CFString::new(name);
    let flag = CFBoolean::from(value);
    unsafe {
        AXUIElementSetAttributeValue(
            element,
            attribute.as_concrete_TypeRef(),
            flag.as_CFTypeRef(),
        )
    }
}

#[derive(Clone, Copy)]
struct WindowFrame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl WindowFrame {
    fn from_capture(frame: screencapturekit::cg::CGRect) -> Self {
        Self {
            x: frame.origin.x,
            y: frame.origin.y,
            width: frame.size.width,
            height: frame.size.height,
        }
    }

    fn from_accessibility(origin: CGPoint, size: CGSize) -> Self {
        Self {
            x: origin.x,
            y: origin.y,
            width: size.width,
            height: size.height,
        }
    }
}

type ApplicationCache = Arc<Mutex<Option<(Instant, Vec<Application>)>>>;

pub struct MacOsHost {
    applications: ApplicationCache,
}

/// Bundle scanning and icon extraction take hundreds of milliseconds, and the
/// installed set rarely changes, so responses are cached briefly.
const APPLICATIONS_CACHE_TTL: Duration = Duration::from_secs(300);
impl MacOsHost {
    pub fn new() -> Self {
        CORE_GRAPHICS_INIT.call_once(|| {
            // ScreenCaptureKit's filter and screenshot APIs assume that
            // CoreGraphics has already initialized its display connection.
            // Without this, selecting the first window aborts the process in
            // CGS_REQUIRE_INIT instead of returning a capture error.
            unsafe { screencapturekit::ffi::sc_initialize_core_graphics() };
        });
        Self {
            applications: Arc::new(Mutex::new(None)),
        }
    }
}

pub fn visible_windows() -> Result<Vec<SCWindow>> {
    let content =
        SCShareableContent::get().context("Screen Recording permission may be required")?;
    Ok(content
        .windows()
        .into_iter()
        .filter(|window| {
            let frame = window.frame();
            window.is_on_screen()
                // Layer 0 is normal windows; dialogs and modal panels (e.g.
                // Photoshop's New Document) sit at slightly higher layers.
                && (0..=8).contains(&window.window_layer())
                && frame.size.width >= 80.0
                && frame.size.height >= 60.0
                && (window.title().is_some_and(|t| !t.trim().is_empty()) || window.owning_application().is_some_and(|a| a.application_name() == "qlmanage"))
        })
        .collect())
}

/// Launch Services identifies the viewer used by Finder for this document.
pub fn document_viewer(path: &std::path::Path) -> Option<String> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSBundle, NSString, NSURL};
    let doc = NSURL::fileURLWithPath(&NSString::from_str(path.to_str()?));
    let app = NSWorkspace::sharedWorkspace().URLForApplicationToOpenURL(&doc)?;
    NSBundle::bundleWithURL(&app)?
        .bundleIdentifier()
        .map(|id| id.to_string())
}

/// A document URL distinguishes identical filenames opened from different worktrees.
pub fn window_document(window: &SCWindow) -> Option<std::path::PathBuf> {
    use objc2_foundation::{NSString, NSURL};
    if !ensure_accessibility(false) {
        return None;
    }
    let owner = window.owning_application()?;
    let app = unsafe { AXUIElementCreateApplication(owner.process_id()) };
    if app.is_null() {
        return None;
    }
    let app = unsafe { CFType::wrap_under_create_rule(app) };
    let windows = ax_attribute(app.as_CFTypeRef(), "AXWindows")
        .ok()?
        .downcast_into::<CFArray>()?;
    let frame = WindowFrame::from_capture(window.frame());
    for win in windows.get_all_values() {
        let Some(origin) = ax_point(win, "AXPosition") else {
            continue;
        };
        let Some(size) = ax_size(win, "AXSize") else {
            continue;
        };
        if frame_distance(frame, WindowFrame::from_accessibility(origin, size)) > 8.0 {
            continue;
        }
        let doc = ax_attribute(win, "AXDocument")
            .ok()?
            .downcast_into::<CFString>()?
            .to_string();
        let path = NSURL::URLWithString(&NSString::from_str(&doc))?
            .path()?
            .to_string();
        return std::fs::canonicalize(path).ok();
    }
    None
}

fn find_window(id: u64) -> Result<SCWindow> {
    visible_windows()?
        .into_iter()
        .find(|w| u64::from(w.window_id()) == id)
        .ok_or_else(|| anyhow!("WINDOW_NOT_FOUND"))
}

fn focus_application(owner_pid: i32) -> Result<()> {
    let running = NSRunningApplication::runningApplicationWithProcessIdentifier(owner_pid);
    if running.as_ref().is_some_and(|app| app.isActive()) {
        // Already the foreground app; raising the specific window is enough.
        return Ok(());
    }

    // A faceless LaunchAgent cannot reliably make another app frontmost through
    // NSRunningApplication.activate on macOS 14+: the call returns true but the
    // window server does not hand the app keyboard focus, so synthesized key
    // events (unlike coordinate-based clicks) go nowhere. Setting kAXFrontmost
    // through the Accessibility API works from a background process.
    let ax_application = unsafe { AXUIElementCreateApplication(owner_pid) };
    let mut focused = false;
    if !ax_application.is_null() {
        let application = unsafe { CFType::wrap_under_create_rule(ax_application) };
        focused = ax_set_bool(application.as_CFTypeRef(), "AXFrontmost", true) == 0;
    }
    if let Some(application) = &running {
        application.activateWithOptions(NSApplicationActivationOptions::empty());
        focused = true;
    }
    if !focused {
        bail!("WINDOW_OWNER_NOT_RUNNING");
    }

    // Activation is asynchronous. Give the window server one short turn before
    // delivering the input that depends on the new foreground app.
    std::thread::sleep(Duration::from_millis(35));
    Ok(())
}

fn ax_attribute(element: CFTypeRef, name: &str) -> Result<CFType> {
    let attribute = CFString::new(name);
    let mut value = ptr::null();
    let error = unsafe {
        AXUIElementCopyAttributeValue(element, attribute.as_concrete_TypeRef(), &mut value)
    };
    if error != 0 || value.is_null() {
        bail!("WINDOW_FOCUS_FAILED: AX attribute {name} returned {error}");
    }
    Ok(unsafe { CFType::wrap_under_create_rule(value) })
}

fn ax_point(element: CFTypeRef, attribute: &str) -> Option<CGPoint> {
    let value = ax_attribute(element, attribute).ok()?;
    let mut point = CGPoint::new(0.0, 0.0);
    (unsafe {
        AXValueGetValue(
            value.as_CFTypeRef(),
            1, // kAXValueCGPointType
            (&mut point as *mut CGPoint).cast(),
        )
    } != 0)
        .then_some(point)
}

fn ax_size(element: CFTypeRef, attribute: &str) -> Option<CGSize> {
    let value = ax_attribute(element, attribute).ok()?;
    let mut size = CGSize::new(0.0, 0.0);
    (unsafe {
        AXValueGetValue(
            value.as_CFTypeRef(),
            2, // kAXValueCGSizeType
            (&mut size as *mut CGSize).cast(),
        )
    } != 0)
        .then_some(size)
}

fn frame_distance(left: WindowFrame, right: WindowFrame) -> f64 {
    (left.x - right.x).abs()
        + (left.y - right.y).abs()
        + (left.width - right.width).abs()
        + (left.height - right.height).abs()
}

/// Raises the exact captured window. Activating an application alone is not
/// sufficient when it owns multiple windows and is already frontmost.
fn raise_window(owner_pid: i32, target_frame: WindowFrame) -> Result<()> {
    let application_ref = unsafe { AXUIElementCreateApplication(owner_pid) };
    if application_ref.is_null() {
        bail!("WINDOW_FOCUS_FAILED: no accessibility application");
    }
    let application = unsafe { CFType::wrap_under_create_rule(application_ref) };
    let windows = ax_attribute(application.as_CFTypeRef(), "AXWindows")?
        .downcast_into::<CFArray>()
        .ok_or_else(|| anyhow!("WINDOW_FOCUS_FAILED: AXWindows is not an array"))?;

    let mut closest = None;
    for window in windows.get_all_values() {
        let Some(origin) = ax_point(window, "AXPosition") else {
            continue;
        };
        let Some(size) = ax_size(window, "AXSize") else {
            continue;
        };
        let distance = frame_distance(WindowFrame::from_accessibility(origin, size), target_frame);
        if closest.is_none_or(|(_, best)| distance < best) {
            closest = Some((window, distance));
        }
    }

    let (window, distance) = closest.ok_or_else(|| anyhow!("WINDOW_FOCUS_FAILED: no AX window"))?;
    // Position and size can differ slightly because of shadows and display
    // scaling, but a large mismatch means this is not the requested window.
    if distance > 24.0 {
        bail!("WINDOW_FOCUS_FAILED: no matching AX window");
    }
    let action = CFString::new("AXRaise");
    let error = unsafe { AXUIElementPerformAction(window, action.as_concrete_TypeRef()) };
    if error != 0 {
        bail!("WINDOW_FOCUS_FAILED: AXRaise returned {error}");
    }
    // Raising alone does not make the window the key window for keyboard input;
    // mark it main and focused so injected keystrokes land here.
    ax_set_bool(window, "AXMain", true);
    ax_set_bool(window, "AXFocused", true);
    std::thread::sleep(Duration::from_millis(15));
    Ok(())
}

fn focus_owner_window(owner_pid: i32, frame: WindowFrame) -> Result<()> {
    focus_application(owner_pid)?;
    if let Err(error) = raise_window(owner_pid, frame) {
        // Some applications expose incomplete accessibility window metadata.
        // Activation still gives input a useful fallback in those cases.
        warn!(owner_pid, %error, "could not raise the exact input window");
    }
    Ok(())
}

fn focus_window_owner(window_id: u64) -> Result<SCWindow> {
    let window = find_window(window_id)?;
    let owner = window
        .owning_application()
        .ok_or_else(|| anyhow!("WINDOW_OWNER_NOT_FOUND"))?;
    focus_owner_window(
        owner.process_id(),
        WindowFrame::from_capture(window.frame()),
    )?;
    Ok(window)
}

fn bgra_to_rgb(bgra: &[u8], width: usize, height: usize, bytes_per_row: usize) -> Vec<u8> {
    let mut rgb = Vec::with_capacity(width * height * 3);
    for row in bgra.chunks(bytes_per_row).take(height) {
        for pixel in row.chunks_exact(4).take(width) {
            rgb.extend_from_slice(&[pixel[2], pixel[1], pixel[0]]);
        }
    }
    rgb
}

fn encode_jpeg(rgb: &[u8], width: u32, height: u32) -> Result<Vec<u8>> {
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 58)
        .encode(rgb, width, height, ColorType::Rgb8.into())
        .map_err(|_| anyhow!("CAPTURE_ENCODE_FAILED"))?;
    Ok(jpeg)
}

/// Grabs one screenshot of a single window via CGWindowListCreateImage and
/// returns it as downscaled RGB. Unlike ScreenCaptureKit's window stream, this
/// path captures the window server's fully composited representation, so it
/// includes out-of-process surfaces such as WKWebView content that SCK returns
/// blank. Downscaled to fit the requested bounds to cap bandwidth.
fn capture_window_rgb(
    window_id: u64,
    max_width: u32,
    max_height: u32,
) -> Result<(Vec<u8>, u32, u32)> {
    // A null rect ({inf, inf}, {0, 0}) tells CoreGraphics to use the window's
    // own bounds.
    let null_rect = CGRect::new(
        &CGPoint::new(f64::INFINITY, f64::INFINITY),
        &CGSize::new(0.0, 0.0),
    );
    let cg_image = create_image(
        null_rect,
        kCGWindowListOptionIncludingWindow,
        window_id as u32,
        kCGWindowImageBoundsIgnoreFraming | kCGWindowImageShouldBeOpaque,
    )
    .ok_or_else(|| anyhow!("CAPTURE_FAILED: window image unavailable"))?;

    let src_width = cg_image.width();
    let src_height = cg_image.height();
    if src_width == 0 || src_height == 0 {
        bail!("CAPTURE_FAILED: empty window image");
    }
    let bytes_per_row = cg_image.bytes_per_row();
    let data = cg_image.data();
    let rgb = bgra_to_rgb(data.bytes(), src_width, src_height, bytes_per_row);

    let scale = (max_width as f64 / src_width as f64)
        .min(max_height as f64 / src_height as f64)
        .min(1.0);
    let out_width = ((src_width as f64) * scale).round().max(1.0) as u32;
    let out_height = ((src_height as f64) * scale).round().max(1.0) as u32;
    if out_width as usize == src_width && out_height as usize == src_height {
        return Ok((rgb, src_width as u32, src_height as u32));
    }
    let source = image::RgbImage::from_raw(src_width as u32, src_height as u32, rgb)
        .ok_or_else(|| anyhow!("CAPTURE_FAILED: image buffer size mismatch"))?;
    let resized = image::imageops::resize(
        &source,
        out_width,
        out_height,
        image::imageops::FilterType::Triangle,
    );
    Ok((resized.into_raw(), out_width, out_height))
}

fn virtual_key_code(key: Key) -> u16 {
    match key {
        Key::Backspace => 51,
        Key::Return => 36,
        Key::Tab => 48,
        Key::Escape => 53,
        Key::Left => 123,
        Key::Right => 124,
        Key::Down => 125,
        Key::Up => 126,
        Key::Delete => 117,
        Key::Unspecified => 0,
    }
}

fn event_source() -> Result<CGEventSource> {
    if unsafe { AXIsProcessTrusted() } == 0 {
        bail!("PERMISSION_REQUIRED: enable Accessibility for the Tailtop host");
    }
    // Remote taps must start with their own modifier state. Sharing the Mac's
    // hardware state turns a plain tap into a Shift- or Command-click.
    CGEventSource::new(CGEventSourceStateID::Private)
        .map_err(|_| anyhow!("PERMISSION_REQUIRED: accessibility"))
}

/// Reports whether the host has Accessibility, and if not, asks macOS to show
/// the native "grant Accessibility" prompt that deep-links to System Settings.
/// Called at startup so a fresh install — or an update that changed the binary
/// signature and revoked the grant — surfaces the onboarding pop-up instead of
/// silently failing every keystroke.
pub fn ensure_accessibility(prompt: bool) -> bool {
    if !prompt {
        return unsafe { AXIsProcessTrusted() != 0 };
    }
    let key = unsafe { CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt) };
    let options =
        CFDictionary::from_CFType_pairs(&[(key.as_CFType(), CFBoolean::true_value().as_CFType())]);
    unsafe { AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef()) != 0 }
}

fn modifier_flags(modifiers: &[Modifier]) -> CGEventFlags {
    modifiers
        .iter()
        .fold(CGEventFlags::empty(), |flags, modifier| {
            flags
                | match modifier {
                    Modifier::Command => CGEventFlags::CGEventFlagCommand,
                    Modifier::Control => CGEventFlags::CGEventFlagControl,
                    Modifier::Unspecified => CGEventFlags::empty(),
                }
        })
}

fn text_key_code(character: char) -> Option<u16> {
    Some(match character.to_ascii_lowercase() {
        'a' => 0,
        's' => 1,
        'd' => 2,
        'f' => 3,
        'h' => 4,
        'g' => 5,
        'z' => 6,
        'x' => 7,
        'c' => 8,
        'v' => 9,
        'b' => 11,
        'q' => 12,
        'w' => 13,
        'e' => 14,
        'r' => 15,
        'y' => 16,
        't' => 17,
        'o' => 31,
        'u' => 32,
        'i' => 34,
        'p' => 35,
        'l' => 37,
        'j' => 38,
        'k' => 40,
        'n' => 45,
        'm' => 46,
        '1' | '!' => 18,
        '2' | '@' => 19,
        '3' | '#' => 20,
        '4' | '$' => 21,
        '6' | '^' => 22,
        '5' | '%' => 23,
        '=' | '+' => 24,
        '9' | '(' => 25,
        '7' | '&' => 26,
        '-' | '_' => 27,
        '8' | '*' => 28,
        '0' | ')' => 29,
        ']' | '}' => 30,
        '[' | '{' => 33,
        '\'' | '"' => 39,
        ';' | ':' => 41,
        '\\' | '|' => 42,
        ',' | '<' => 43,
        '/' | '?' => 44,
        '.' | '>' => 47,
        ' ' => 49,
        '`' | '~' => 50,
        _ => return None,
    })
}

fn post_key(
    source: &CGEventSource,
    key_code: u16,
    text: Option<&str>,
    flags: CGEventFlags,
) -> Result<()> {
    for is_down in [true, false] {
        let event = CGEvent::new_keyboard_event(source.clone(), key_code, is_down)
            .map_err(|_| anyhow!("CGEvent create failed"))?;
        // Set the unicode string on the key-down only. Attaching it to the
        // key-up too makes some text systems insert the character twice or
        // mis-order rapid input.
        if let (true, Some(text)) = (is_down, text) {
            event.set_string(text);
        }
        event.set_flags(flags);
        event.post(CGEventTapLocation::HID);
    }
    Ok(())
}

#[async_trait]
impl PlatformHost for MacOsHost {
    async fn windows(&self) -> Result<Vec<Window>> {
        tokio::task::spawn_blocking(|| {
            visible_windows()?
                .into_iter()
                .map(|window| {
                    let frame = window.frame();
                    let app = window.owning_application();
                    Ok(Window {
                        owner_pid: app.as_ref().map(|owner| owner.process_id()),
                        id: u64::from(window.window_id()),
                        application_id: app
                            .as_ref()
                            .map(|a| a.bundle_identifier())
                            .unwrap_or_default(),
                        application_name: app
                            .as_ref()
                            .map(|a| a.application_name())
                            .unwrap_or_else(|| "Unknown".into()),
                        title: window.title().unwrap_or_else(|| "Untitled".into()),
                        frame: Some(Rect {
                            x: frame.origin.x,
                            y: frame.origin.y,
                            width: frame.size.width,
                            height: frame.size.height,
                        }),
                        visible: true,
                    })
                })
                .collect()
        })
        .await?
    }

    async fn capture_preview(
        &self,
        window_id: u64,
        width: u32,
        height: u32,
        after_sequence: u64,
    ) -> Result<CapturedFrame> {
        tokio::task::spawn_blocking(move || {
            let (rgb, width, height) =
                capture_window_rgb(window_id, width.clamp(160, 1440), height.clamp(160, 1440))?;
            let mut hash = DefaultHasher::new();
            rgb.hash(&mut hash);
            let sequence = hash.finish() >> 12; // Safe to round-trip through a JavaScript number.
            let jpeg = if after_sequence == sequence && after_sequence != 0 {
                Vec::new()
            } else {
                encode_jpeg(&rgb, width, height)?
            };
            Ok(CapturedFrame {
                sequence,
                width,
                height,
                jpeg,
            })
        })
        .await?
    }

    async fn click(
        &self,
        window_id: u64,
        normalized_x: f64,
        normalized_y: f64,
        click_count: u32,
        button: MouseButton,
    ) -> Result<()> {
        if !(0.0..=1.0).contains(&normalized_x) || !(0.0..=1.0).contains(&normalized_y) {
            bail!("INVALID_INPUT");
        }
        tokio::task::spawn_blocking(move || {
            let frame = focus_window_owner(window_id)?.frame();
            let point = CGPoint::new(
                frame.origin.x + frame.size.width * normalized_x,
                frame.origin.y + frame.size.height * normalized_y,
            );
            let source = event_source()?;
            let (down, up, cg_button) = match button {
                MouseButton::Right => (
                    CGEventType::RightMouseDown,
                    CGEventType::RightMouseUp,
                    CGMouseButton::Right,
                ),
                MouseButton::Left | MouseButton::Unspecified => (
                    CGEventType::LeftMouseDown,
                    CGEventType::LeftMouseUp,
                    CGMouseButton::Left,
                ),
            };
            // Move the cursor to the target first. GPU- and web-rendered apps
            // (e.g. WebKit) hit-test against the pointer's real position, so a
            // down/up with no preceding move is dropped; a plain AppKit app
            // tolerates its absence. This makes taps land everywhere.
            CGEvent::new_mouse_event(source.clone(), CGEventType::MouseMoved, point, cg_button)
                .map_err(|_| anyhow!("CGEvent create failed"))?
                .post(CGEventTapLocation::HID);
            for _ in 0..click_count.clamp(1, 2) {
                CGEvent::new_mouse_event(source.clone(), down, point, cg_button)
                    .map_err(|_| anyhow!("CGEvent create failed"))?
                    .post(CGEventTapLocation::HID);
                CGEvent::new_mouse_event(source.clone(), up, point, cg_button)
                    .map_err(|_| anyhow!("CGEvent create failed"))?
                    .post(CGEventTapLocation::HID);
            }
            Ok(())
        })
        .await?
    }

    async fn pointer_event(
        &self,
        window_id: u64,
        normalized_x: f64,
        normalized_y: f64,
        button: MouseButton,
        phase: PointerPhase,
    ) -> Result<()> {
        if !(0.0..=1.0).contains(&normalized_x) || !(0.0..=1.0).contains(&normalized_y) {
            bail!("INVALID_INPUT");
        }
        tokio::task::spawn_blocking(move || {
            if phase == PointerPhase::Unspecified {
                bail!("INVALID_INPUT: unspecified pointer phase");
            }
            let window = if phase == PointerPhase::Down {
                focus_window_owner(window_id)?
            } else {
                find_window(window_id)?
            };
            let frame = window.frame();
            let point = CGPoint::new(
                frame.origin.x + frame.size.width * normalized_x,
                frame.origin.y + frame.size.height * normalized_y,
            );
            let (event_type, cg_button) = match (button, phase) {
                (MouseButton::Right, PointerPhase::Down) => {
                    (CGEventType::RightMouseDown, CGMouseButton::Right)
                }
                (MouseButton::Right, PointerPhase::Move) => {
                    (CGEventType::RightMouseDragged, CGMouseButton::Right)
                }
                (MouseButton::Right, PointerPhase::Up) => {
                    (CGEventType::RightMouseUp, CGMouseButton::Right)
                }
                (_, PointerPhase::Down) => (CGEventType::LeftMouseDown, CGMouseButton::Left),
                (_, PointerPhase::Move) => (CGEventType::LeftMouseDragged, CGMouseButton::Left),
                (_, PointerPhase::Up) => (CGEventType::LeftMouseUp, CGMouseButton::Left),
                (_, PointerPhase::Unspecified) => unreachable!(),
            };
            let source = event_source()?;
            // A press must land where the pointer is; move there first so GPU-
            // and web-rendered apps hit-test the press correctly (see click()).
            if phase == PointerPhase::Down {
                CGEvent::new_mouse_event(source.clone(), CGEventType::MouseMoved, point, cg_button)
                    .map_err(|_| anyhow!("CGEvent create failed"))?
                    .post(CGEventTapLocation::HID);
            }
            CGEvent::new_mouse_event(source, event_type, point, cg_button)
                .map_err(|_| anyhow!("CGEvent create failed"))?
                .post(CGEventTapLocation::HID);
            Ok(())
        })
        .await?
    }

    async fn scroll(&self, window_id: u64, delta_x: f64, delta_y: f64) -> Result<()> {
        if !delta_x.is_finite() || !delta_y.is_finite() {
            bail!("INVALID_INPUT: non-finite scroll delta");
        }
        tokio::task::spawn_blocking(move || {
            focus_window_owner(window_id)?;
            let horizontal = delta_x.clamp(-500.0, 500.0).round() as i32;
            let vertical = delta_y.clamp(-500.0, 500.0).round() as i32;
            if horizontal == 0 && vertical == 0 {
                return Ok(());
            }
            CGEvent::new_scroll_event(
                event_source()?,
                ScrollEventUnit::PIXEL,
                2,
                vertical,
                horizontal,
                0,
            )
            .map_err(|_| anyhow!("CGEvent scroll creation failed"))?
            .post(CGEventTapLocation::HID);
            Ok(())
        })
        .await?
    }

    async fn input_text(
        &self,
        window_id: u64,
        text: String,
        modifiers: Vec<Modifier>,
    ) -> Result<()> {
        tokio::task::spawn_blocking(move || {
            focus_window_owner(window_id)?;
            let source = event_source()?;
            let flags = modifier_flags(&modifiers);
            for character in text.chars() {
                if flags.is_empty() {
                    let mut encoded = [0; 4];
                    post_key(&source, 0, Some(character.encode_utf8(&mut encoded)), flags)?;
                } else {
                    // Shortcut chords must look like physical key presses.
                    // Setting a Unicode string on the same CGEvent can make
                    // AppKit interpret Command+A as inserted text instead.
                    let key_code = text_key_code(character)
                        .ok_or_else(|| anyhow!("INVALID_INPUT: unsupported shortcut key"))?;
                    let mut chord = flags;
                    if r##"!@#$%^&*()_+{}":|<>?~"##.contains(character) {
                        chord |= CGEventFlags::CGEventFlagShift;
                    }
                    post_key(&source, key_code, None, chord)?;
                }
            }
            Ok(())
        })
        .await?
    }

    async fn input_key(&self, window_id: u64, key: Key, modifiers: Vec<Modifier>) -> Result<()> {
        tokio::task::spawn_blocking(move || {
            focus_window_owner(window_id)?;
            if key == Key::Unspecified {
                bail!("INVALID_INPUT: unspecified key");
            }
            post_key(
                &event_source()?,
                virtual_key_code(key),
                None,
                modifier_flags(&modifiers),
            )
        })
        .await?
    }

    async fn applications(&self, include_icons: bool) -> Result<Vec<Application>> {
        let cache = self.applications.clone();
        tokio::task::spawn_blocking(move || {
            let strip = |applications: &[Application]| {
                if include_icons {
                    applications.to_vec()
                } else {
                    applications
                        .iter()
                        .map(|application| Application {
                            icon_png: Vec::new(),
                            ..application.clone()
                        })
                        .collect()
                }
            };
            if let Ok(cached) = cache.lock()
                && let Some((scanned_at, applications)) = cached.as_ref()
                && scanned_at.elapsed() < APPLICATIONS_CACHE_TTL
            {
                return Ok(strip(applications));
            }
            let applications = apps::installed_applications();
            if let Ok(mut cached) = cache.lock() {
                *cached = Some((Instant::now(), applications.clone()));
            }
            Ok(strip(&applications))
        })
        .await?
    }

    async fn launch_application(&self, application_id: String) -> Result<()> {
        tokio::task::spawn_blocking(move || apps::launch(&application_id)).await?
    }
}

#[cfg(test)]
mod tests {
    use super::{bgra_to_rgb, modifier_flags, text_key_code, virtual_key_code};
    use crate::types::{Key, Modifier};
    use core_graphics::event::CGEventFlags;

    #[test]
    fn normalized_coordinates_reject_out_of_range() {
        assert!(!(0.0..=1.0).contains(&1.1));
    }

    #[test]
    fn converts_padded_bgra_rows_to_rgb() {
        assert_eq!(
            bgra_to_rgb(&[3, 2, 1, 4, 0, 0, 0, 0, 6, 5, 4, 7, 0, 0, 0, 0], 1, 2, 8),
            [1, 2, 3, 4, 5, 6]
        );
    }

    #[test]
    fn maps_tailtop_keys_to_macos_virtual_key_codes() {
        assert_eq!(virtual_key_code(Key::Return), 36);
        assert_eq!(virtual_key_code(Key::Backspace), 51);
        assert_eq!(virtual_key_code(Key::Left), 123);
    }

    #[test]
    fn maps_shortcut_characters_and_modifiers() {
        assert_eq!(text_key_code('C'), Some(8));
        assert_eq!(text_key_code('v'), Some(9));
        assert_eq!(text_key_code('1'), Some(18));
        assert_eq!(text_key_code('+'), Some(24));
        assert_eq!(
            modifier_flags(&[Modifier::Command, Modifier::Control]),
            CGEventFlags::CGEventFlagCommand | CGEventFlags::CGEventFlagControl
        );
    }
}
