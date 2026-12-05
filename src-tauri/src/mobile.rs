//! The phone app: the same frontend, showing the remote UI, with a socket to a
//! desktop Orca instead of a local git and terminal backend.

#[path = "mobile_download.rs"]
mod download;
use crate::remote::{self, RemoteState};
use serde::Serialize;

#[derive(Serialize)]
struct ClipboardImage {
    base64: String,
    mime: String,
}

/// Remove WKWebView's default form accessory bar (`^ v ✓`) above the iOS
/// software keyboard. Orca renders its own compact key bar with a keyboard
/// dismiss toggle, so the WebKit form bar just wastes vertical space.
#[cfg(target_os = "ios")]
unsafe fn hide_webview_input_accessory(webview_ptr: *const objc2::runtime::AnyObject) {
    use objc2::{
        ffi, msg_send,
        runtime::{AnyClass, AnyObject, Sel},
        sel,
    };
    use std::ffi::{CStr, CString};

    let scroll: *mut AnyObject = msg_send![webview_ptr, scrollView];
    if scroll.is_null() {
        return;
    }
    let subviews: *mut AnyObject = msg_send![scroll, subviews];
    if subviews.is_null() {
        return;
    }
    let count: usize = msg_send![subviews, count];
    let mut target: *mut AnyObject = std::ptr::null_mut();
    for i in 0..count {
        let sub: *mut AnyObject = msg_send![subviews, objectAtIndex: i];
        if sub.is_null() {
            continue;
        }
        let cls: *const AnyClass = ffi::object_getClass(sub as *const _);
        if cls.is_null() {
            continue;
        }
        let name = CStr::from_ptr(ffi::class_getName(cls)).to_string_lossy();
        if name.starts_with("WKContent") {
            target = sub;
            break;
        }
    }
    if target.is_null() {
        return;
    }

    let orig_cls: *const AnyClass = ffi::object_getClass(target as *const _);
    if orig_cls.is_null() {
        return;
    }
    let orig_name = CStr::from_ptr(ffi::class_getName(orig_cls)).to_string_lossy();
    if orig_name.ends_with("_OrcaNoAccessory") {
        return;
    }

    let Ok(new_name) = CString::new(format!("{orig_name}_OrcaNoAccessory")) else {
        return;
    };

    let mut sub_cls = ffi::objc_getClass(new_name.as_ptr()) as *mut AnyClass;
    if sub_cls.is_null() {
        sub_cls = ffi::objc_allocateClassPair(orig_cls as *mut AnyClass, new_name.as_ptr(), 0);
        if sub_cls.is_null() {
            return;
        }
        unsafe extern "C-unwind" fn nil_accessory(_this: *mut AnyObject, _cmd: Sel) -> *mut AnyObject {
            std::ptr::null_mut()
        }
        let sel = sel!(inputAccessoryView);
        let imp: objc2::runtime::Imp = std::mem::transmute(
            nil_accessory as unsafe extern "C-unwind" fn(*mut AnyObject, Sel) -> *mut AnyObject,
        );
        let _ = ffi::class_addMethod(sub_cls, sel, imp, c"@@:".as_ptr());
        ffi::objc_registerClassPair(sub_cls);
    }

    if !sub_cls.is_null() {
        ffi::object_setClass(target as *mut _, sub_cls);
    }
}

/// iOS 26 and later draw the tab bar and navigation buttons natively (and as a
/// side rail on iPhone Duo). Read the real OS version; WebKit's user agent can
/// report a compatibility version.
#[tauri::command]
fn supports_native_chrome() -> bool {
    #[cfg(target_os = "ios")]
    {
        use objc2_foundation::{NSOperatingSystemVersion, NSProcessInfo};
        NSProcessInfo::processInfo().isOperatingSystemAtLeastVersion(NSOperatingSystemVersion {
            majorVersion: 26,
            minorVersion: 0,
            patchVersion: 0,
        })
    }
    #[cfg(not(target_os = "ios"))]
    false
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
#[repr(i32)]
enum PointerAction { Hide, Move, Click, Secondary }

#[tauri::command]
async fn native_pointer(window: tauri::WebviewWindow, x: f64, y: f64, handle_x: f64, handle_y: f64, revision: u64, action: PointerAction) -> Result<bool, String> {
    #[cfg(target_os = "ios")]
    {
        unsafe extern "C" {
            fn tailtop_pointer(web: *mut std::ffi::c_void, x: f64, y: f64, handle_x: f64, handle_y: f64, revision: u64, action: i32) -> bool;
        }
        let (send, receive) = tokio::sync::oneshot::channel();
        window.with_webview(move |webview| {
            let handled = unsafe { tailtop_pointer(webview.inner().cast(), x, y, handle_x, handle_y, revision, action as i32) };
            let _ = send.send(handled);
        }).map_err(|e| e.to_string())?;
        receive.await.map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (window, x, y, handle_x, handle_y, revision, action);
        Ok(false)
    }
}

/// Tell UIKit which appearance the app is in: "system" to follow the phone, or
/// "light" / "dark" to pin it for a fixed theme. UIKit draws the glass (tab bar,
/// navigation buttons, iPhone Duo's rail), the keyboard and the status bar from
/// this, not from the page. Also paints the native backdrop (window, webview,
/// overscroll) in the page colour, so no other colour shows at launch or when
/// the page rubber-bands.
#[tauri::command]
fn set_appearance(window: tauri::WebviewWindow, appearance: String, background: [u8; 3]) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    window
        .with_webview(move |webview| unsafe {
            use objc2::{class, msg_send, runtime::AnyObject};
            let view = &*(webview.inner() as *const AnyObject);
            hide_webview_input_accessory(view);
            let [r, g, b] = background;
            let page: *mut AnyObject = msg_send![
                class!(UIColor),
                colorWithRed: r as f64 / 255.0,
                green: g as f64 / 255.0,
                blue: b as f64 / 255.0,
                alpha: 1.0f64
            ];
            let _: () = msg_send![view, setBackgroundColor: page];
            let _: () = msg_send![view, setUnderPageBackgroundColor: page];
            let scroll: *mut AnyObject = msg_send![view, scrollView];
            let _: () = msg_send![scroll, setBackgroundColor: page];
            let win: *mut AnyObject = msg_send![view, window];
            if !win.is_null() {
                // UIUserInterfaceStyle: 0 unspecified (follow the system), 1 light, 2 dark.
                let style: isize = match appearance.as_str() {
                    "light" => 1,
                    "dark" => 2,
                    _ => 0,
                };
                let _: () = msg_send![win, setOverrideUserInterfaceStyle: style];
                let _: () = msg_send![win, setBackgroundColor: page];
            }
        })
        .map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "ios"))]
    let _ = (window, appearance, background);
    Ok(())
}

/// Read plain text directly from UIPasteboard on the main thread so iOS does not
/// show WebKit's "Paste / Siri" callout bubble or reject clipboard access.
#[tauri::command]
async fn read_clipboard_text(app: tauri::AppHandle) -> Result<Option<String>, String> {
    #[cfg(target_os = "ios")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let result = objc2::rc::autoreleasepool(|_| unsafe {
                use objc2::{class, msg_send, runtime::AnyObject};
                use std::ffi::CStr;
                let pasteboard: *mut AnyObject = msg_send![class!(UIPasteboard), generalPasteboard];
                if pasteboard.is_null() {
                    return None;
                }
                let ns_str: *mut AnyObject = msg_send![pasteboard, string];
                if ns_str.is_null() {
                    return None;
                }
                let utf8: *const std::ffi::c_char = msg_send![ns_str, UTF8String];
                if utf8.is_null() {
                    return None;
                }
                Some(CStr::from_ptr(utf8).to_string_lossy().into_owned())
            });
            let _ = tx.send(result);
        })
        .map_err(|e| e.to_string())?;
        return rx.await.map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = app;
        Ok(None)
    }
}

/// Write plain text directly to UIPasteboard on iOS.
#[tauri::command]
async fn write_clipboard_text(app: tauri::AppHandle, text: String) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            objc2::rc::autoreleasepool(|_| unsafe {
                use objc2::{class, msg_send, runtime::AnyObject};
                use std::ffi::CString;
                let pasteboard: *mut AnyObject = msg_send![class!(UIPasteboard), generalPasteboard];
                if !pasteboard.is_null() {
                    if let Ok(cstr) = CString::new(text) {
                        let ns_str: *mut AnyObject =
                            msg_send![class!(NSString), stringWithUTF8String: cstr.as_ptr()];
                        if !ns_str.is_null() {
                            let _: () = msg_send![pasteboard, setString: ns_str];
                        }
                    }
                }
            });
            let _ = tx.send(());
        })
        .map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, text);
    }
    Ok(())
}

/// Read an image directly from UIPasteboard on iOS (e.g. copied screenshot or photo)
/// and return it base64-encoded for uploading to the desktop.
#[tauri::command]
async fn read_clipboard_image(app: tauri::AppHandle) -> Result<Option<ClipboardImage>, String> {
    #[cfg(target_os = "ios")]
    {
        extern "C" {
            fn UIImagePNGRepresentation(
                image: *mut objc2::runtime::AnyObject,
            ) -> *mut objc2::runtime::AnyObject;
            fn UIImageJPEGRepresentation(
                image: *mut objc2::runtime::AnyObject,
                compression_quality: f64,
            ) -> *mut objc2::runtime::AnyObject;
        }

        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let result = objc2::rc::autoreleasepool(|_| unsafe {
                use objc2::{class, msg_send, runtime::AnyObject};
                use std::ffi::CStr;
                let pasteboard: *mut AnyObject = msg_send![class!(UIPasteboard), generalPasteboard];
                if pasteboard.is_null() {
                    return None;
                }
                let has_images: bool = msg_send![pasteboard, hasImages];
                if !has_images {
                    return None;
                }
                let image: *mut AnyObject = msg_send![pasteboard, image];
                if image.is_null() {
                    return None;
                }
                let mut mime = "image/png";
                let mut data: *mut AnyObject = UIImagePNGRepresentation(image);
                let png_len: usize = if !data.is_null() {
                    msg_send![data, length]
                } else {
                    0
                };
                if data.is_null() || png_len > 2_000_000 {
                    let jpg: *mut AnyObject = UIImageJPEGRepresentation(image, 0.85);
                    if !jpg.is_null() {
                        data = jpg;
                        mime = "image/jpeg";
                    }
                }
                if data.is_null() {
                    return None;
                }
                let b64_ns: *mut AnyObject = msg_send![data, base64EncodedStringWithOptions: 0usize];
                if b64_ns.is_null() {
                    return None;
                }
                let utf8: *const std::ffi::c_char = msg_send![b64_ns, UTF8String];
                if utf8.is_null() {
                    return None;
                }
                let base64 = CStr::from_ptr(utf8).to_string_lossy().into_owned();
                if base64.is_empty() {
                    return None;
                }
                Some(ClipboardImage {
                    base64,
                    mime: mime.to_string(),
                })
            });
            let _ = tx.send(result);
        })
        .map_err(|e| e.to_string())?;
        return rx.await.map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = app;
        Ok(None)
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_haptics::init())
        .plugin(tauri_plugin_barcode_scanner::init())
        .plugin(tauri_plugin_system_components::init())
        .setup(|app| {
            #[cfg(target_os = "ios")]
            {
                use tauri::Manager;
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.with_webview(|webview| unsafe {
                        let view = &*(webview.inner() as *const objc2::runtime::AnyObject);
                        hide_webview_input_accessory(view);
                    });
                }
            }
            #[cfg(not(target_os = "ios"))]
            let _ = app;
            Ok(())
        })
        .manage(RemoteState::default())
        .manage(download::Downloads::default())
        .invoke_handler(tauri::generate_handler![
            download::save_mobile_download,
            remote::remote_connect,
            remote::remote_send,
            remote::remote_disconnect,
            remote::remote_is_connected,
            supports_native_chrome,
            native_pointer,
            set_appearance,
            read_clipboard_text,
            write_clipboard_text,
            read_clipboard_image,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Tailtop");
}
