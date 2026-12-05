fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/desktop/window_icon.m");
        cc::Build::new()
            .file("src/desktop/window_icon.m")
            .flag("-fobjc-arc")
            .compile("window_icon");
        // ScreenCaptureKit's Swift bridge uses the system Swift runtime.
        println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        println!("cargo:rerun-if-changed=src/ios_pointer.m");
        cc::Build::new()
            .file("src/ios_pointer.m")
            .flag("-fobjc-arc")
            .compile("ios_pointer");
    }
    tauri_build::build()
}
