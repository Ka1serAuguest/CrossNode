use std::path::Path;

pub enum AcquireOutcome {
    Primary(SingleInstanceGuard),
    ActivatedExisting,
    ExistingClosing,
    LockUnavailable,
}

impl std::fmt::Debug for AcquireOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Primary(_) => f.write_str("AcquireOutcome::Primary(..)"),
            Self::ActivatedExisting => f.write_str("AcquireOutcome::ActivatedExisting"),
            Self::ExistingClosing => f.write_str("AcquireOutcome::ExistingClosing"),
            Self::LockUnavailable => f.write_str("AcquireOutcome::LockUnavailable"),
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

#[cfg_attr(not(windows), allow(dead_code))]
fn normalize_scope_key(scope: &Path) -> String {
    let mut normalized = scope.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        normalized = normalized.replace('/', "\\");
        if let Some(stripped) = normalized.strip_prefix(r"\\?\") {
            normalized = stripped.to_string();
        }
        normalized = normalized.to_lowercase();
        while normalized.ends_with('\\') {
            if normalized.len() == 1 {
                break;
            }
            if normalized.len() == 3
                && normalized.as_bytes()[0].is_ascii_alphabetic()
                && normalized.as_bytes()[1] == b':'
            {
                break;
            }
            normalized.pop();
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(stripped) = normalized.strip_prefix(r"\\?\") {
            normalized = stripped.to_string();
        }
        while normalized.len() > 1 && normalized.ends_with('/') {
            normalized.pop();
        }
    }
    format!("{:016x}", fnv1a_64(normalized.as_bytes()))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn mutex_name(scope: &Path) -> String {
    let hash = normalize_scope_key(scope);
    format!("Local\\CrossnodeDesktop.Instance.{hash}")
}

#[cfg_attr(not(windows), allow(dead_code))]
fn pipe_name(scope: &Path) -> String {
    let hash = normalize_scope_key(scope);
    format!(r"\\.\pipe\CrossnodeDesktop.Wake.{hash}")
}

#[cfg(windows)]
mod platform {
    use super::{AcquireOutcome, mutex_name, pipe_name};
    use std::path::Path;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{
        CloseHandle, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY,
        ERROR_PIPE_CONNECTED, GENERIC_READ, GENERIC_WRITE, GetLastError, HANDLE,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_NONE, FlushFileBuffers, OPEN_EXISTING,
        PIPE_ACCESS_DUPLEX, ReadFile, WriteFile,
    };
    use windows::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
        PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT, WaitNamedPipeW,
    };
    use windows::Win32::System::Threading::CreateMutexW;
    use windows::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow;
    use windows::core::PCWSTR;

    #[derive(Debug)]
    pub struct SingleInstanceGuard {
        mutex_handle: isize,
        pipe_name: String,
        closing: Arc<AtomicBool>,
        stopped: Arc<AtomicBool>,
        listener_started: AtomicBool,
    }

    struct OwnedHandle(HANDLE);

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    fn to_wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn write_pipe(handle: HANDLE, mut data: &[u8]) -> bool {
        while !data.is_empty() {
            let mut written: u32 = 0;
            if unsafe { WriteFile(handle, Some(data), Some(&mut written), None) }.is_err()
                || written == 0
            {
                return false;
            }
            data = &data[written as usize..];
        }
        unsafe {
            let _ = FlushFileBuffers(handle);
        }
        true
    }

    fn read_pipe_line(handle: HANDLE) -> Option<String> {
        let mut buf = [0u8; 128];
        let mut total = 0usize;
        while total < buf.len() {
            let mut read: u32 = 0;
            match unsafe { ReadFile(handle, Some(&mut buf[total..]), Some(&mut read), None) } {
                Ok(()) if read > 0 => {
                    total += read as usize;
                    if buf[..total].contains(&b'\n') {
                        break;
                    }
                }
                _ => break,
            }
        }
        if total == 0 {
            return None;
        }
        let end = buf[..total]
            .iter()
            .position(|&b| b == b'\n')
            .unwrap_or(total);
        Some(String::from_utf8_lossy(&buf[..end]).trim().to_string())
    }

    fn send_activate(mutex: &[u16], pipe: &str, timeout: Duration) -> AcquireOutcome {
        let wide_pipe = to_wide(pipe);
        let deadline = Instant::now() + timeout;
        loop {
            match unsafe {
                CreateFileW(
                    PCWSTR(wide_pipe.as_ptr()),
                    GENERIC_READ.0 | GENERIC_WRITE.0,
                    FILE_SHARE_NONE,
                    None,
                    OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL,
                    None,
                )
            } {
                Ok(handle) => {
                    let owned = OwnedHandle(handle);
                    if !write_pipe(owned.0, b"ACTIVATE\n") {
                        if Instant::now() >= deadline {
                            return AcquireOutcome::LockUnavailable;
                        }
                        std::thread::sleep(Duration::from_millis(30));
                        continue;
                    }
                    if let Some(response) = read_pipe_line(owned.0) {
                        if response.starts_with("CLOSING") {
                            return AcquireOutcome::ExistingClosing;
                        }
                        if let Some(pid_text) = response.strip_prefix("PID ") {
                            if let Ok(pid) = pid_text.trim().parse::<u32>() {
                                unsafe {
                                    let _ = AllowSetForegroundWindow(pid);
                                }
                                let _ = write_pipe(owned.0, b"OK\n");
                                return AcquireOutcome::ActivatedExisting;
                            }
                        }
                        if response == "OK" || response.starts_with("OK ") {
                            return AcquireOutcome::ActivatedExisting;
                        }
                    }
                    if Instant::now() >= deadline {
                        return AcquireOutcome::LockUnavailable;
                    }
                    std::thread::sleep(Duration::from_millis(30));
                }
                Err(err) => {
                    let now = Instant::now();
                    if now >= deadline {
                        return AcquireOutcome::LockUnavailable;
                    }
                    if err.code() == ERROR_PIPE_BUSY.into() {
                        let remaining_ms = deadline
                            .saturating_duration_since(now)
                            .as_millis()
                            .min(100) as u32;
                        let waited = unsafe {
                            WaitNamedPipeW(PCWSTR(wide_pipe.as_ptr()), remaining_ms.max(1))
                        }
                        .as_bool();
                        if !waited {
                            std::thread::sleep(Duration::from_millis(30));
                        }
                    } else if err.code() == ERROR_FILE_NOT_FOUND.into() {
                        // The previous listener can disappear just before its
                        // mutex. Do not waste the whole wake timeout after exit.
                        if let Ok(Some(guard)) = claim(mutex, pipe) {
                            return AcquireOutcome::Primary(guard);
                        }
                        std::thread::sleep(Duration::from_millis(30));
                    } else {
                        return AcquireOutcome::LockUnavailable;
                    }
                }
            }
        }
    }

    fn wake_pipe_for_shutdown(pipe: &str) {
        let wide_pipe = to_wide(pipe);
        for _ in 0..3 {
            match unsafe {
                CreateFileW(
                    PCWSTR(wide_pipe.as_ptr()),
                    GENERIC_READ.0 | GENERIC_WRITE.0,
                    FILE_SHARE_NONE,
                    None,
                    OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL,
                    None,
                )
            } {
                Ok(handle) => {
                    let owned = OwnedHandle(handle);
                    let _ = write_pipe(owned.0, b"STOP\n");
                    return;
                }
                Err(err) if err.code() == ERROR_PIPE_BUSY.into() => {
                    unsafe {
                        let _ = WaitNamedPipeW(PCWSTR(wide_pipe.as_ptr()), 50);
                    }
                }
                Err(_) => return,
            }
        }
    }

    impl SingleInstanceGuard {
        fn new(handle: HANDLE, pipe_name: String) -> Self {
            Self {
                mutex_handle: handle.0 as isize,
                pipe_name,
                closing: Arc::new(AtomicBool::new(false)),
                stopped: Arc::new(AtomicBool::new(false)),
                listener_started: AtomicBool::new(false),
            }
        }

        pub fn mark_closing(&self) {
            self.closing.store(true, Ordering::Release);
        }

        pub fn start_listener<F>(&self, on_activate: F)
        where
            F: Fn() + Send + Sync + 'static,
        {
            if self.listener_started.swap(true, Ordering::AcqRel) {
                return;
            }
            let pipe_name = self.pipe_name.clone();
            let closing = Arc::clone(&self.closing);
            let stopped = Arc::clone(&self.stopped);
            let _ = std::thread::Builder::new()
                .name("crossnode-single-instance".into())
                .spawn(move || {
                    let wide_pipe = to_wide(&pipe_name);
                    while !stopped.load(Ordering::Acquire) {
                        let pipe = unsafe {
                            CreateNamedPipeW(
                                PCWSTR(wide_pipe.as_ptr()),
                                PIPE_ACCESS_DUPLEX,
                                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                                PIPE_UNLIMITED_INSTANCES,
                                512,
                                512,
                                1000,
                                None,
                            )
                        };
                        if pipe.is_invalid() {
                            std::thread::sleep(Duration::from_millis(50));
                            continue;
                        }
                        if stopped.load(Ordering::Acquire) {
                            unsafe {
                                let _ = CloseHandle(pipe);
                            }
                            break;
                        }
                        let connected = match unsafe { ConnectNamedPipe(pipe, None) } {
                            Ok(()) => true,
                            Err(err) => err.code() == ERROR_PIPE_CONNECTED.into(),
                        };
                        if !connected {
                            unsafe {
                                let _ = CloseHandle(pipe);
                            }
                            continue;
                        }
                        if stopped.load(Ordering::Acquire) {
                            unsafe {
                                let _ = DisconnectNamedPipe(pipe);
                                let _ = CloseHandle(pipe);
                            }
                            break;
                        }

                        let request = read_pipe_line(pipe).unwrap_or_default();
                        if closing.load(Ordering::Acquire) {
                            let _ = write_pipe(pipe, b"CLOSING\n");
                            unsafe {
                                let _ = DisconnectNamedPipe(pipe);
                                let _ = CloseHandle(pipe);
                            }
                            continue;
                        }
                        if request.contains("ACTIVATE") {
                            let reply = format!("PID {}\n", std::process::id());
                            let _ = write_pipe(pipe, reply.as_bytes());
                            let mut ack = [0u8; 32];
                            let mut ack_read: u32 = 0;
                            let _ = unsafe {
                                ReadFile(pipe, Some(&mut ack), Some(&mut ack_read), None)
                            };
                            unsafe {
                                let _ = DisconnectNamedPipe(pipe);
                                let _ = CloseHandle(pipe);
                            }
                            on_activate();
                        } else {
                            unsafe {
                                let _ = DisconnectNamedPipe(pipe);
                                let _ = CloseHandle(pipe);
                            }
                        }
                    }
                });
        }
    }

    impl Drop for SingleInstanceGuard {
        fn drop(&mut self) {
            self.stopped.store(true, Ordering::Release);
            self.closing.store(true, Ordering::Release);
            if self.listener_started.load(Ordering::Acquire) {
                wake_pipe_for_shutdown(&self.pipe_name);
            }
            if self.mutex_handle != 0 {
                let handle = HANDLE(self.mutex_handle as *mut core::ffi::c_void);
                if !handle.is_invalid() {
                    unsafe {
                        let _ = CloseHandle(handle);
                    }
                }
            }
        }
    }

    fn claim(mutex: &[u16], pipe: &str) -> Result<Option<SingleInstanceGuard>, ()> {
        let handle = unsafe { CreateMutexW(None, false, PCWSTR(mutex.as_ptr())) }.map_err(|_| ())?;
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            unsafe { let _ = CloseHandle(handle); }
            Ok(None)
        } else {
            Ok(Some(SingleInstanceGuard::new(handle, pipe.to_owned())))
        }
    }

    pub fn acquire_or_activate(scope: &Path) -> AcquireOutcome {
        let mutex = to_wide(&mutex_name(scope));
        let pipe = pipe_name(scope);
        match claim(&mutex, &pipe) {
            Ok(Some(guard)) => AcquireOutcome::Primary(guard),
            Ok(None) => {
                let result = send_activate(&mutex, &pipe, Duration::from_millis(1500));
                // A crash or a final shutdown can remove the listener between
                // observing the mutex and connecting. Keep single-instance
                // ownership on recovery instead of starting without a guard.
                if matches!(result, AcquireOutcome::LockUnavailable) {
                    if let Ok(Some(guard)) = claim(&mutex, &pipe) {
                        return AcquireOutcome::Primary(guard);
                    }
                }
                result
            }
            Err(()) => AcquireOutcome::LockUnavailable,
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::AcquireOutcome;
    use std::path::Path;

    #[derive(Debug)]
    pub struct SingleInstanceGuard;

    impl SingleInstanceGuard {
        pub fn mark_closing(&self) {}

        pub fn start_listener<F>(&self, _on_activate: F)
        where
            F: Fn() + Send + Sync + 'static,
        {
        }
    }

    pub fn acquire_or_activate(_scope: &Path) -> AcquireOutcome {
        AcquireOutcome::Primary(SingleInstanceGuard)
    }
}

pub use platform::{SingleInstanceGuard, acquire_or_activate};

/// The listener can report CLOSING before its marker is written or after the
/// marker is cleared. Reacquire the scoped mutex until the old owner lets go.
#[cfg(windows)]
pub fn acquire_for_launch(scope: &Path, budget: std::time::Duration) -> AcquireOutcome {
    let deadline = std::time::Instant::now() + budget;
    let mut closing = false;
    loop {
        match acquire_or_activate(scope) {
            AcquireOutcome::ExistingClosing => closing = true,
            AcquireOutcome::LockUnavailable if closing => (),
            outcome => return outcome,
        }
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() { return AcquireOutcome::ExistingClosing; }
        std::thread::sleep(remaining.min(std::time::Duration::from_millis(60)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn scope_names_are_deterministic_and_isolated() {
        let scope_a = PathBuf::from(r"C:\Users\Test\Crossnode\Data");
        let scope_b = PathBuf::from(r"C:\Users\Test\Crossnode\Other");
        assert_eq!(normalize_scope_key(&scope_a).len(), 16);
        assert_eq!(mutex_name(&scope_a), mutex_name(&scope_a));
        assert_eq!(pipe_name(&scope_a), pipe_name(&scope_a));
        assert_ne!(mutex_name(&scope_a), mutex_name(&scope_b));
        assert_ne!(pipe_name(&scope_a), pipe_name(&scope_b));

        #[cfg(windows)]
        {
            let slash_variant = PathBuf::from("c:/users/test/crossnode/data/");
            let verbatim_variant = PathBuf::from(r"\\?\C:\Users\Test\Crossnode\Data\");
            assert_eq!(mutex_name(&scope_a), mutex_name(&slash_variant));
            assert_eq!(pipe_name(&scope_a), pipe_name(&verbatim_variant));

            let drive_root = PathBuf::from(r"C:\");
            let drive_root_extra = PathBuf::from(r"c:///");
            assert_eq!(
                normalize_scope_key(&drive_root),
                normalize_scope_key(&drive_root_extra)
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn second_instance_activates_primary_and_invokes_callback() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        use std::time::{Duration, Instant};

        let scope = std::env::temp_dir().join(format!(
            "crossnode-single-instance-{}",
            uuid::Uuid::new_v4()
        ));
        let guard = match acquire_or_activate(&scope) {
            AcquireOutcome::Primary(guard) => guard,
            other => panic!("expected Primary, got {other:?}"),
        };
        let activations = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&activations);
        guard.start_listener(move || {
            counter.fetch_add(1, Ordering::SeqCst);
        });

        let second = acquire_or_activate(&scope);
        assert!(
            matches!(second, AcquireOutcome::ActivatedExisting),
            "expected ActivatedExisting, got {second:?}"
        );

        let deadline = Instant::now() + Duration::from_secs(2);
        while activations.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(activations.load(Ordering::SeqCst), 1);

        drop(guard);

        let reacquired = acquire_or_activate(&scope);
        assert!(
            matches!(reacquired, AcquireOutcome::Primary(_)),
            "expected Primary after drop, got {reacquired:?}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn owner_exiting_before_listener_starts_does_not_lose_the_guard() {
        let scope = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let AcquireOutcome::Primary(old) = acquire_or_activate(&scope) else { panic!("primary"); };
        let exit = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(100));
            drop(old);
        });
        let started = std::time::Instant::now();
        let recovered = acquire_or_activate(&scope);
        exit.join().unwrap();
        assert!(started.elapsed() < std::time::Duration::from_millis(1200));
        assert!(matches!(recovered, AcquireOutcome::Primary(_)), "{recovered:?}");
    }

    #[cfg(windows)]
    #[test]
    fn closing_primary_reports_existing_closing() {
        let scope = std::env::temp_dir().join(format!(
            "crossnode-single-instance-closing-{}",
            uuid::Uuid::new_v4()
        ));
        let guard = match acquire_or_activate(&scope) {
            AcquireOutcome::Primary(guard) => guard,
            other => panic!("expected Primary, got {other:?}"),
        };
        guard.start_listener(|| {});
        guard.mark_closing();

        let second = acquire_or_activate(&scope);
        assert!(
            matches!(second, AcquireOutcome::ExistingClosing),
            "expected ExistingClosing, got {second:?}"
        );

        drop(guard);
    }

    #[cfg(windows)]
    #[test]
    fn closing_handoff_reacquires_without_a_marker_and_never_bypasses_a_live_owner() {
        use std::time::Duration;
        let scope = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let AcquireOutcome::Primary(guard) = acquire_or_activate(&scope) else { panic!("primary"); };
        guard.start_listener(|| {});
        guard.mark_closing();
        assert!(matches!(acquire_for_launch(&scope, Duration::from_millis(100)), AcquireOutcome::ExistingClosing));
        let closer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(140));
            drop(guard);
        });
        let result = acquire_for_launch(&scope, Duration::from_secs(4));
        closer.join().unwrap();
        assert!(matches!(result, AcquireOutcome::Primary(_)), "{result:?}");
    }
}
