//! The browser build. The page downloads IW4PK shards, hands them to
//! [`mount_shard`], then calls [`run`] once.

#[cfg(target_arch = "wasm32")]
mod entry {
    use std::path::PathBuf;

    use wasm_bindgen::prelude::*;

    const GAMES: &str = "/games";

    /// Mount one shard under `/games/<game_dir>`. Returns the number of files.
    #[wasm_bindgen]
    pub fn mount_shard(game_dir: &str, bytes: Vec<u8>) -> Result<u32, JsValue> {
        let root = format!("{GAMES}/{game_dir}");
        vfs::mount_shard(root, bytes)
            .map(|n| n as u32)
            .map_err(|e| JsValue::from_str(&e))
    }

    /// Mount one shard tagged with `name` so it can be unmounted when switching maps.
    #[wasm_bindgen]
    pub fn mount_named_shard(game_dir: &str, name: &str, bytes: Vec<u8>) -> Result<u32, JsValue> {
        let root = format!("{GAMES}/{game_dir}");
        vfs::mount_named_shard(root, name, bytes)
            .map(|n| n as u32)
            .map_err(|e| JsValue::from_str(&e))
    }

    /// Remove all files previously mounted under `name`.
    #[wasm_bindgen]
    pub fn unmount_shard(name: &str) -> u32 {
        vfs::unmount_shard(name) as u32
    }

    /// Start the main menu on the canvas `#iw4l-canvas`.
    #[wasm_bindgen]
    pub fn run() {
        start(bootstrap::LaunchMode::Menu);
    }

    /// Start straight on a map (for example `mp_rust`).
    #[wasm_bindgen]
    pub fn run_map(map: &str) {
        start(bootstrap::LaunchMode::Map(map.to_owned()));
    }

    /// A WebRTC link to player `member` finished its handshake.
    #[wasm_bindgen]
    pub fn net_open(member: u32) {
        net::web_link::on_open(member);
    }

    /// The link to player `member` is gone.
    #[wasm_bindgen]
    pub fn net_close(member: u32) {
        net::web_link::on_close(member);
    }

    /// A message arrived from player `member`. Lanes: 0 control, 1 data, 2 bulk.
    #[wasm_bindgen]
    pub fn net_message(member: u32, lane: u8, bytes: Vec<u8>) {
        if let Some(lane) = net::web_link::Lane::from_u8(lane) {
            net::web_link::on_message(member, lane, bytes);
        }
    }

    /// Step the relay. Returns what must be sent, packed as repeated
    /// `[member u32 LE][lane u8][len u32 LE][bytes]`.
    #[wasm_bindgen]
    pub fn net_tick() -> Vec<u8> {
        let mut packed = Vec::new();
        for (member, lane, bytes) in net::web_link::tick() {
            packed.extend_from_slice(&member.to_le_bytes());
            packed.push(lane as u8);
            packed.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            packed.extend_from_slice(&bytes);
        }
        packed
    }

    /// Settings and profile files the engine wrote, packed as repeated
    /// `[path_len u32 LE][path][len u32 LE][bytes]` for the page to keep.
    #[wasm_bindgen]
    pub fn persist_dump() -> Vec<u8> {
        let mut packed = Vec::new();
        let wanted = |path: &str, len: usize| {
            let lower = path.to_lowercase();
            len <= 1 << 20
                && (lower.ends_with(".cfg") || lower.ends_with(".txt") || lower.ends_with(".dat"))
                && !lower.contains("log")
        };
        for (path, bytes) in vfs::export_written("/iw4l-artifacts", wanted) {
            packed.extend_from_slice(&(path.len() as u32).to_le_bytes());
            packed.extend_from_slice(path.as_bytes());
            packed.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            packed.extend_from_slice(&bytes);
        }
        packed
    }

    /// Put a kept file back before the engine starts.
    #[wasm_bindgen]
    pub fn persist_load(path: &str, bytes: Vec<u8>) {
        let path = std::path::Path::new("/").join(path);
        if let Some(parent) = path.parent() {
            let _ = vfs::create_dir_all(parent);
        }
        let _ = vfs::write(path, bytes);
    }

    /// Debug: 0 = no shadows, 1 = shadows, 2 = everything in shadow (call before the engine starts).
    #[wasm_bindgen]
    pub fn set_shadows(mode: u8) {
        d3d9_sm3::set_shadows(mode);
    }

    /// Step the audio control loop and prepare queued clips (called from the page timer).
    #[wasm_bindgen]
    pub fn audio_tick() {
        audio::browser_tick();
    }

    /// Interleaved stereo samples for the page's Web Audio node.
    #[wasm_bindgen]
    pub fn audio_pull(frames: u32, device_rate: u32) -> Vec<f32> {
        let mut out = Vec::new();
        audio::browser_pull(frames as usize, device_rate, &mut out);
        out
    }

    /// Create a room on this tab (the menu's CREATE GAME).
    #[wasm_bindgen]
    pub fn net_host(map: &str, mode: &str) {
        net::web_link::request(net::web_link::PageAction::Host {
            map: map.to_owned(),
            mode: mode.to_owned(),
        });
    }

    /// Update the map and mode of the hosted lobby.
    #[wasm_bindgen]
    pub fn net_update_lobby(map: &str, mode: &str) {
        net::web_link::request(net::web_link::PageAction::UpdateLobby {
            map: map.to_owned(),
            mode: mode.to_owned(),
        });
    }

    /// Join the first room the lobby list shows.
    #[wasm_bindgen]
    pub fn net_join_first() {
        net::web_link::request(net::web_link::PageAction::JoinFirst);
    }

    /// Start the match of the room this tab hosts.
    #[wasm_bindgen]
    pub fn net_start(map: &str, mode: &str) {
        net::web_link::request(net::web_link::PageAction::Start {
            map: map.to_owned(),
            mode: mode.to_owned(),
        });
    }

    /// Leave or close the current lobby.
    #[wasm_bindgen]
    pub fn net_leave() {
        net::web_link::request(net::web_link::PageAction::LeaveLobby);
    }

    /// Whether active gameplay currently wants Pointer Lock (mouse look).
    #[wasm_bindgen]
    pub fn want_pointer_lock() -> bool {
        console::want_pointer_lock()
    }

    /// Whether the local player is currently aiming down sights.
    #[wasm_bindgen]
    pub fn is_ads_active() -> bool {
        console::is_ads_active()
    }

    /// Live multiplayer state as JSON for the page UI.
    #[wasm_bindgen]
    pub fn net_status() -> String {
        net::web_link::status_json()
    }

    fn start(mode: bootstrap::LaunchMode) {
        console_error_panic_hook::set_once();
        diag::set_console_sink(|line| web_sys::console::log_1(&line.into()));
        let artifacts = PathBuf::from("/iw4l-artifacts");
        let _ = vfs::create_dir_all(&artifacts);
        diag::init_log(&artifacts);
        bootstrap::launch(
            asset_transport::GamesRoot(PathBuf::from(GAMES)),
            artifacts,
            mode,
            None,
            sim::HostCheats::default(),
        );
    }
}
