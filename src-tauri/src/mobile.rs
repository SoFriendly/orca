//! The phone app: the same frontend, showing the remote UI, with a socket to a
//! desktop Orca instead of a local git and terminal backend.

use crate::remote::{self, RemoteState};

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

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_haptics::init())
        .plugin(tauri_plugin_barcode_scanner::init())
        .plugin(tauri_plugin_system_components::init())
        .manage(RemoteState::default())
        .invoke_handler(tauri::generate_handler![
            remote::remote_connect,
            remote::remote_send,
            remote::remote_disconnect,
            remote::remote_is_connected,
            supports_native_chrome,
            set_appearance,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Orca");
}
