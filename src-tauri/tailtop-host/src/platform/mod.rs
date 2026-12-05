use crate::types::{Application, Key, Modifier, MouseButton, PointerPhase, Window};
use anyhow::Result;
use async_trait::async_trait;

#[derive(Clone, Debug)]
pub struct CapturedFrame {
    pub sequence: u64,
    pub width: u32,
    pub height: u32,
    pub jpeg: Vec<u8>,
}

#[async_trait]
pub trait PlatformHost: Send + Sync {
    async fn windows(&self) -> Result<Vec<Window>>;
    async fn capture_preview(
        &self,
        window_id: u64,
        width: u32,
        height: u32,
        after_sequence: u64,
    ) -> Result<CapturedFrame>;
    async fn click(
        &self,
        window_id: u64,
        normalized_x: f64,
        normalized_y: f64,
        click_count: u32,
        button: MouseButton,
    ) -> Result<()>;
    async fn pointer_event(
        &self,
        window_id: u64,
        normalized_x: f64,
        normalized_y: f64,
        button: MouseButton,
        phase: PointerPhase,
    ) -> Result<()>;
    async fn scroll(&self, window_id: u64, delta_x: f64, delta_y: f64) -> Result<()>;
    async fn input_text(
        &self,
        window_id: u64,
        text: String,
        modifiers: Vec<Modifier>,
    ) -> Result<()>;
    async fn input_key(&self, window_id: u64, key: Key, modifiers: Vec<Modifier>) -> Result<()>;
    async fn applications(&self, include_icons: bool) -> Result<Vec<Application>>;
    async fn launch_application(&self, application_id: String) -> Result<()>;
    /// Stop screen capture and release related resources; called when the
    /// last client disconnects so idle capture streams do not burn CPU.
    fn end_captures(&self) {}
}

#[cfg(target_os = "macos")]
pub mod macos;
