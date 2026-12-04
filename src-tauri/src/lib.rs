//! Orca is one app with two shapes. On a computer it is the full git client and
//! terminal. On a phone it is a remote for a desktop Orca, reached over Tailscale.

#[cfg(desktop)]
mod desktop;
#[cfg(mobile)]
mod mobile;
#[cfg(mobile)]
mod remote;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(desktop)]
    desktop::run();
    #[cfg(mobile)]
    mobile::run();
}
