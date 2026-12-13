use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use serde_json::{Value, json};
#[cfg(any(unix, test))]
use std::time::Instant;

const MARKER_FILE: &str = "desktop-closing.json";
const MAX_AGE_MS: u64 = 25_000;
#[cfg(any(not(windows), test))]
const MAX_WAIT_MS: u64 = 20_000;

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut core::ffi::c_void;
    fn WaitForSingleObject(handle: *mut core::ffi::c_void, millis: u32) -> u32;
    fn CloseHandle(handle: *mut core::ffi::c_void) -> i32;
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn marker_path(control_root: &Path) -> PathBuf {
    control_root.join(MARKER_FILE)
}

fn read_marker(path: &Path) -> Option<(u32, u64)> {
    let bytes = fs::read(path).ok()?;
    let parsed: Value = serde_json::from_slice(&bytes).ok()?;
    let pid = u32::try_from(parsed.get("pid")?.as_u64()?).ok()?;
    let started_at_ms = parsed.get("started_at_ms")?.as_u64()?;
    if pid == 0 {
        return None;
    }
    Some((pid, started_at_ms))
}

fn remove_if_pid_matches(path: &Path, expected_pid: u32) {
    if read_marker(path).is_some_and(|(pid, _)| pid == expected_pid) {
        let _ = fs::remove_file(path);
    }
}

/// Record that the current desktop process is tearing down in the background
/// so an immediate relaunch waits cleanly for lock release instead of failing BUSY.
pub fn mark_closing(control_root: &Path) {
    let _ = fs::create_dir_all(control_root);
    let path = marker_path(control_root);
    let payload = json!({
        "pid": std::process::id(),
        "started_at_ms": now_ms(),
    })
    .to_string();
    let temp = control_root.join(format!("{MARKER_FILE}.{}.tmp", std::process::id()));
    if fs::write(&temp, payload.as_bytes()).is_ok() {
        if fs::rename(&temp, &path).is_err() {
            let _ = fs::remove_file(&temp);
            let _ = fs::write(&path, payload.as_bytes());
        }
    } else {
        let _ = fs::write(&path, payload.as_bytes());
    }
}

/// Clear the closing marker only if it still belongs to the current PID.
pub fn clear_closing(control_root: &Path) {
    remove_if_pid_matches(&marker_path(control_root), std::process::id());
}

#[cfg(windows)]
fn wait_for_pid(pid: u32, budget: Duration) -> bool {
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const WAIT_OBJECT_0: u32 = 0;
    let millis = u32::try_from(budget.as_millis()).unwrap_or(u32::MAX);
    let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
    if handle.is_null() {
        return std::io::Error::last_os_error().raw_os_error() == Some(87); // ERROR_INVALID_PARAMETER
    }
    let exited = unsafe { WaitForSingleObject(handle, millis) == WAIT_OBJECT_0 };
    unsafe { CloseHandle(handle); }
    exited
}

/// Windows has an independent per-scope instance guard. A recycled PID in a
/// marker must never delay opening the workbench or disturb another process.
#[cfg(windows)]
pub fn discard_stale_marker(control_root: &Path) {
    let path = marker_path(control_root);
    let Some(marker @ (pid, since)) = read_marker(&path) else { return; };
    if (now_ms().abs_diff(since) > MAX_AGE_MS || wait_for_pid(pid, Duration::ZERO))
        && read_marker(&path) == Some(marker)
    {
        let _ = fs::remove_file(path);
    }
}

#[cfg(unix)]
fn wait_for_pid(pid: u32, budget: Duration) {
    let Ok(raw_pid) = i32::try_from(pid) else {
        return;
    };
    let started = Instant::now();
    while started.elapsed() < budget {
        let alive = unsafe { libc::kill(raw_pid, 0) == 0 };
        if !alive {
            break;
        }
        std::thread::sleep(Duration::from_millis(40));
    }
}

#[cfg(not(any(windows, unix)))]
fn wait_for_pid(_pid: u32, _budget: Duration) {}

/// If a prior desktop instance is actively tearing down, wait briefly for it to
/// finish releasing exclusive locks before spawning the new Host.
#[cfg(any(not(windows), test))]
pub fn wait_if_closing(control_root: &Path) {
    let path = marker_path(control_root);
    let Some((pid, started_at_ms)) = read_marker(&path) else {
        return;
    };
    if pid == std::process::id() {
        return;
    }
    let age_ms = now_ms().saturating_sub(started_at_ms);
    if age_ms > MAX_AGE_MS {
        remove_if_pid_matches(&path, pid);
        return;
    }
    let remaining_ms = MAX_WAIT_MS.min(MAX_AGE_MS.saturating_sub(age_ms));
    wait_for_pid(pid, Duration::from_millis(remaining_ms));
    // Give the OS a brief moment if WaitForSingleObject returned on handle signal
    // right as the old process unlinked its marker, then clean up stale matching marker.
    remove_if_pid_matches(&path, pid);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("crossnode-handoff-{name}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn clear_closing_respects_owning_pid() {
        let dir = temp_dir("pid-owner");
        mark_closing(&dir);
        let path = marker_path(&dir);
        assert!(path.exists());
        fs::write(
            &path,
            json!({"pid": std::process::id().saturating_add(999_999), "started_at_ms": now_ms()}).to_string(),
        )
        .unwrap();
        clear_closing(&dir);
        assert!(path.exists(), "must not clear a marker owned by another PID");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn advisory_cleanup_keeps_an_unrelated_live_pid_and_discards_a_dead_one() {
        let dir = temp_dir("dead-owner");
        let path = marker_path(&dir);
        let mut child = Command::new(env!("CROSSNODE_NODE"))
            .args(["-e", "process.stdin.resume()"]).stdin(std::process::Stdio::piped()).spawn().unwrap();
        fs::write(&path, json!({"pid":child.id(),"started_at_ms":now_ms()}).to_string()).unwrap();
        discard_stale_marker(&dir);
        assert!(path.exists());
        drop(child.stdin.take());
        child.wait().unwrap();
        discard_stale_marker(&dir);
        assert!(!path.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn wait_if_closing_removes_stale_marker_immediately() {
        let dir = temp_dir("stale");
        let path = marker_path(&dir);
        let stale_started = now_ms().saturating_sub(MAX_AGE_MS + 5_000);
        fs::write(&path, json!({"pid": 999_998, "started_at_ms": stale_started}).to_string()).unwrap();
        let started = Instant::now();
        wait_if_closing(&dir);
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(!path.exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn wait_if_closing_waits_for_live_process_exit() {
        let dir = temp_dir("live-wait");
        let path = marker_path(&dir);
        let mut child = Command::new(env!("CROSSNODE_NODE"))
            .args(["-e", "setTimeout(()=>{}, 180)"])
            .spawn()
            .unwrap();
        let child_pid = child.id();
        fs::write(&path, json!({"pid": child_pid, "started_at_ms": now_ms()}).to_string()).unwrap();
        let started = Instant::now();
        wait_if_closing(&dir);
        let elapsed = started.elapsed();
        let _ = child.wait();
        assert!(elapsed >= Duration::from_millis(80), "elapsed was {elapsed:?}");
        assert!(!path.exists());
        fs::remove_dir_all(&dir).unwrap();
    }
}
