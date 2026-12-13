//! Startup diagnostics. The only input accepted from the main Owner page is
//! a fixed phase name. All durations use the desktop's own monotonic clock.
use std::ffi::OsString;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Instant;
use windows::Win32::System::SystemInformation::GetLocalTime;

const DAY_MS: u64 = 86_400_000;
const PHASES: &[&str] = &[
    "shell", "project", "latest_turn", "editable", "text_ready",
    "button_ready", "follow_up_ready", "empty_workspace",
];

fn offset(start: u64, now: u64) -> Option<u64> {
    if start >= DAY_MS || now >= DAY_MS { return None; }
    let age = (now + DAY_MS - start) % DAY_MS;
    // Discard clock jumps or invalid hints. Never use them to control startup.
    (age < 300_000).then_some(age)
}

/// WSH Timer reports milliseconds since local midnight after conversion in
/// Start-Crossnode.vbs. Include the trip through the launcher and CreateProcess.
pub fn shortcut_offset(args: &[OsString]) -> Option<u64> {
    let value = args.windows(2).find(|a| a[0] == "--shortcut-start-ms")?;
    let start = value[1].to_str()?.parse().ok()?;
    let time = unsafe { GetLocalTime() };
    let now = ((u64::from(time.wHour) * 60 + u64::from(time.wMinute)) * 60
        + u64::from(time.wSecond)) * 1000 + u64::from(time.wMilliseconds);
    offset(start, now)
}

pub struct Startup {
    pub id: String,
    pub shortcut_ms: Option<u64>,
    pub isolated: bool,
    start: Instant,
    log: PathBuf,
    seen: AtomicU32,
}

impl Startup {
    pub fn new(start: Instant, shortcut_ms: Option<u64>, isolated: bool, log: PathBuf) -> Self {
        Self {
            id: uuid::Uuid::new_v4().simple().to_string(),
            shortcut_ms, isolated, start, log, seen: AtomicU32::new(0),
        }
    }

    fn record(&self, phase: &str) -> Option<String> {
        let index = PHASES.iter().position(|&name| name == phase)?;
        let mask = 1_u32 << index;
        if self.seen.fetch_or(mask, Ordering::Relaxed) & mask != 0 { return None; }
        let elapsed = self.start.elapsed().as_millis() as u64;
        let row = serde_json::json!({
            "lifecycle":"desktop_interactive", "startup_id":self.id, "phase":phase,
            "isolated":self.isolated, "elapsed_ms":elapsed,
            "shortcut_elapsed_ms":self.shortcut_ms.map(|ms| ms + elapsed),
        });
        Some(format!("{row}\n"))
    }
}

#[tauri::command]
pub fn startup_phase(window: tauri::WebviewWindow, state: tauri::State<'_, Startup>, phase: String) {
    if window.label() != "main" { return; }
    let Some(line) = state.record(&phase) else { return; };
    let log = state.log.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(log) {
            let _ = file.write_all(line.as_bytes());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shortcut_midnight_and_bad_clock() {
        assert_eq!(offset(5, 9), Some(4));
        assert_eq!(offset(DAY_MS - 31, 11), Some(42));
        assert_eq!(offset(9000, 500), None);
        assert_eq!(offset(u64::MAX, 1000), None);
        assert_eq!(shortcut_offset(&[]), None);
    }

    #[test]
    fn phases_are_fixed_once_and_include_only_measured_offsets() {
        let clock = Startup::new(Instant::now(), Some(42), true, PathBuf::new());
        assert!(clock.record("unexpected text").is_none());
        let row: serde_json::Value = serde_json::from_str(&clock.record("editable").unwrap()).unwrap();
        assert_eq!(row["shortcut_elapsed_ms"], row["elapsed_ms"].as_u64().unwrap() + 42);
        assert!(clock.record("editable").is_none());
        assert!(clock.record("text_ready").is_some());
        let direct = Startup::new(Instant::now(), None, false, PathBuf::new());
        let native: serde_json::Value = serde_json::from_str(&direct.record("shell").unwrap()).unwrap();
        assert!(native["shortcut_elapsed_ms"].is_null());
    }
}
