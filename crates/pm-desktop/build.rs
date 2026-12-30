// The app's commands, each allowed by name: the connect page (capabilities/default.json) gets
// the connect page's; the node's page (and the offline page) only the player's, the update's and
// the downloads', through a capability the app adds for their origin (src/native.rs,
// `PAGE_COMMANDS`); phone mode's page also `phone_leave` (src/phone.rs, `PHONE_COMMANDS`).
const COMMANDS: &[&str] = &[
    "saved",
    "open_saved",
    "connect_manual",
    "follow_moved",
    "discover_nodes",
    "sign_in",
    "sign_in_there",
    "retry_sign_in",
    "use_phone_for_now",
    "clear_sign_in",
    "ring_connect",
    "phone_saved",
    "phone_available",
    "phone_account",
    "connect_with_kept",
    "resume_phone",
    "phone_ring",
    "open_phone",
    "phone_leave",
    "node_leave",
    "ring_cancel",
    "open_ring",
    "forget",
    "has_downloads",
    "open_offline",
    "crash_report",
    "crash_dismiss",
    "crash_share",
    "playback_log",
    "playback_share",
    "update_state",
    "update_check",
    "update_install",
    "native_load",
    "native_ahead",
    "native_play",
    "native_pause",
    "native_seek",
    "native_stop",
    "native_status",
    "downloads_state",
    "downloads_keep",
    "downloads_remove_all",
    "downloads_limit",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("the app's build step");
}
