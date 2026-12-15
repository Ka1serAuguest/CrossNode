#[cfg(not(windows))]
#[allow(dead_code)]
pub fn embedded_browser_ensure() -> Result<(), &'static str> {
    Err("Embedded WebView2 requires Windows")
}

#[cfg(windows)]
pub use win::*;

#[cfg(windows)]
mod win {
    use serde_json::{Value, json};
    use std::collections::{BTreeMap, BTreeSet, HashMap};
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::result::Result;
    use std::sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    };
    use std::{
        cell::{Cell, RefCell},
        path::PathBuf,
        rc::{Rc, Weak},
        time::Duration,
    };
    use tauri::{Emitter, Manager, WebviewWindow, WindowEvent};
    use tokio::sync::{Mutex, oneshot};
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
    use windows::{
        Win32::{
            Foundation::{E_FAIL, HWND, RECT},
            System::Com::{IStream, STREAM_SEEK_SET},
            UI::{
                Shell::SHCreateMemStream,
                WindowsAndMessaging::{
                    CreateWindowExW, DestroyWindow, HWND_TOP, SW_SHOWNA, SWP_NOZORDER,
                    SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE,
                    SetWindowPos, ShowWindow, WINDOW_EX_STYLE, WS_CHILD, WS_CLIPCHILDREN,
                    WS_CLIPSIBLINGS,
                },
            },
        },
        core::{BOOL, HSTRING, Interface, PCWSTR, PWSTR, Result as ComResult, w},
    };

    const AUTO_PNG_SOFT_LIMIT: usize = 384 * 1024;
    const MAX_BRIDGE_HEADER_BYTES: usize = 32 * 1024;
    const MAX_BRIDGE_BODY_BYTES: usize = 8 * 1024 * 1024;
    const MAX_BRIDGE_CONCURRENCY: usize = 32;
    const MAX_IMPORT_COOKIES: usize = 5000;
    const MAX_INPUT_ACTIONS: usize = 32;
    const MAX_INPUT_COORD: f64 = 100_000.0;
    const MAX_WHEEL_DELTA: f64 = 100_000.0;
    const MAX_INSERT_TEXT_CHARS: usize = 65_536;
    const MAX_KEY_STR_CHARS: usize = 64;
    const NATIVE_BRIDGE_FILE: &str = ".native-com-bridge.json";

    #[derive(Clone, Copy, PartialEq, Eq, Debug)]
    enum BridgeMode {
        NativeCom,
        Cdp,
    }

    struct NativeComBridge {
        port: u16,
        info_path: PathBuf,
        stopped: Arc<AtomicBool>,
    }

    impl NativeComBridge {
        fn start(root: PathBuf, window: WebviewWindow) -> Result<Arc<Self>, String> {
            std::fs::create_dir_all(&root).map_err(err)?;
            let (listener, port) = bind_unrestricted_loopback().map_err(err)?;
            let token = format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            );
            let info_path = root.join(NATIVE_BRIDGE_FILE);
            let payload = json!({
                "port": port,
                "token": token,
                "pid": std::process::id(),
            });
            std::fs::write(&info_path, payload.to_string()).map_err(err)?;

            let stopped = Arc::new(AtomicBool::new(false));
            let thread_stopped = stopped.clone();
            let thread_token = Arc::new(token);
            let active_conns = Arc::new(AtomicUsize::new(0));

            std::thread::Builder::new()
                .name("crossnode-native-com-bridge".into())
                .spawn(move || {
                    for incoming in listener.incoming() {
                        if thread_stopped.load(Ordering::Acquire) {
                            break;
                        }
                        let Ok(stream) = incoming else {
                            if thread_stopped.load(Ordering::Acquire) {
                                break;
                            }
                            continue;
                        };
                        if active_conns.fetch_add(1, Ordering::AcqRel) >= MAX_BRIDGE_CONCURRENCY {
                            active_conns.fetch_sub(1, Ordering::AcqRel);
                            let mut s = stream;
                            let _ = write_http_json(
                                &mut s,
                                503,
                                "Service Unavailable",
                                &json!({"ok": false, "error": "Bridge busy"}),
                            );
                            continue;
                        }
                        struct ConnGuard(Arc<AtomicUsize>);
                        impl Drop for ConnGuard {
                            fn drop(&mut self) {
                                self.0.fetch_sub(1, Ordering::AcqRel);
                            }
                        }
                        let win = window.clone();
                        let tok = thread_token.clone();
                        let guard = ConnGuard(active_conns.clone());
                        if std::thread::Builder::new()
                            .name("crossnode-native-com-req".into())
                            .spawn(move || {
                                let _guard = guard;
                                handle_bridge_connection(stream, &win, &tok);
                            })
                            .is_err()
                        {
                            // guard dropped on error if moved, wait: if spawn fails, closure is dropped so guard drops automatically.
                        }
                    }
                })
                .map_err(err)?;

            Ok(Arc::new(Self {
                port,
                info_path,
                stopped,
            }))
        }

        fn shutdown(&self) {
            if !self.stopped.swap(true, Ordering::AcqRel) {
                let _ = TcpStream::connect(("127.0.0.1", self.port));
            }
            let _ = std::fs::remove_file(&self.info_path);
        }
    }

    impl Drop for NativeComBridge {
        fn drop(&mut self) {
            self.shutdown();
        }
    }

    pub struct EmbeddedBrowserManager {
        root: PathBuf,
        creating: Mutex<()>,
        bridge: StdMutex<Option<Arc<NativeComBridge>>>,
    }
    impl EmbeddedBrowserManager {
        pub fn new(root: PathBuf) -> Self {
            Self {
                root,
                creating: Mutex::new(()),
                bridge: StdMutex::new(None),
            }
        }

        fn ensure_bridge(&self, window: &WebviewWindow) -> Result<u16, String> {
            let mut slot = self.bridge.lock().map_err(err)?;
            if let Some(existing) = slot.as_ref()
                && !existing.stopped.load(Ordering::Acquire)
            {
                return Ok(existing.port);
            }
            let bridge = NativeComBridge::start(self.root.clone(), window.clone())?;
            let port = bridge.port;
            *slot = Some(bridge);
            Ok(port)
        }

        pub fn shutdown_bridge(&self) {
            if let Ok(mut slot) = self.bridge.lock()
                && let Some(bridge) = slot.take()
            {
                bridge.shutdown();
            }
            let _ = std::fs::remove_file(self.root.join(NATIVE_BRIDGE_FILE));
        }
    }

    fn err(e: impl std::fmt::Display) -> String {
        format!("WebView2: {e}")
    }
    fn port(text: &str) -> Option<u16> {
        let line = text.lines().next()?;
        if !line.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        line.parse().ok().filter(|n| *n != 0)
    }
    fn loopback(value: &str) -> bool {
        ["http://127.0.0.1:", "http://localhost:"]
            .iter()
            .any(|prefix| {
                value
                    .strip_prefix(prefix)
                    .is_some_and(|s| !s.contains(['\n', '\r']) && port(s).is_some())
            })
    }

    // Chromium blocks HTTP(S) connections to a fixed list of non-HTTP ports.
    fn is_restricted_port(p: u16) -> bool {
        matches!(
            p,
            0 | 1
                | 7
                | 9
                | 11
                | 13
                | 15
                | 17
                | 19
                | 20
                | 21
                | 22
                | 23
                | 25
                | 37
                | 42
                | 43
                | 53
                | 69
                | 77
                | 79
                | 87
                | 95
                | 101
                | 102
                | 103
                | 104
                | 109
                | 110
                | 111
                | 113
                | 115
                | 117
                | 119
                | 123
                | 135
                | 137
                | 139
                | 143
                | 161
                | 179
                | 389
                | 427
                | 465
                | 512
                | 513
                | 514
                | 515
                | 526
                | 530
                | 531
                | 532
                | 540
                | 548
                | 554
                | 556
                | 563
                | 587
                | 601
                | 636
                | 989
                | 990
                | 993
                | 995
                | 1719
                | 1720
                | 1723
                | 2049
                | 3659
                | 4045
                | 4190
                | 5060
                | 5061
                | 6000..=6063
                | 6566
                | 6665..=6669
                | 6679
                | 6697
                | 10080
        )
    }

    fn bind_unrestricted_loopback() -> std::io::Result<(TcpListener, u16)> {
        let mut held = Vec::new();
        for _ in 0..64 {
            let listener = TcpListener::bind(("127.0.0.1", 0))?;
            let bound_port = listener.local_addr()?.port();
            if !is_restricted_port(bound_port) {
                return Ok((listener, bound_port));
            }
            held.push(listener);
        }
        Err(std::io::Error::new(
            std::io::ErrorKind::AddrNotAvailable,
            "Unable to allocate an unrestricted loopback port",
        ))
    }

    fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
        let max_len = a.len().max(b.len());
        let mut diff = a.len() ^ b.len();
        for i in 0..max_len {
            let x = *a.get(i).unwrap_or(&0);
            let y = *b.get(i).unwrap_or(&0);
            diff |= (x ^ y) as usize;
        }
        diff == 0
    }

    fn verify_bearer_auth(header: Option<&str>, expected_token: &str) -> bool {
        let Some(raw) = header else {
            return false;
        };
        let Some(provided) = raw.trim().strip_prefix("Bearer ") else {
            return false;
        };
        !expected_token.is_empty()
            && constant_time_eq(provided.trim().as_bytes(), expected_token.as_bytes())
    }

    fn encode_base64(input: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
        for chunk in input.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
            let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
            let triple = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
            if chunk.len() > 1 {
                out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
            } else {
                out.push('=');
            }
            if chunk.len() > 2 {
                out.push(TABLE[(triple & 0x3f) as usize] as char);
            } else {
                out.push('=');
            }
        }
        out
    }

    fn normalize_cookie_domain(raw: &str) -> String {
        raw.trim().trim_start_matches('.').to_ascii_lowercase()
    }

    fn cookie_domain_matches(cookie_domain: &str, target_domain: &str) -> bool {
        let cookie_norm = normalize_cookie_domain(cookie_domain);
        let target_norm = normalize_cookie_domain(target_domain);
        if cookie_norm.is_empty() || target_norm.is_empty() {
            return false;
        }
        cookie_norm == target_norm
            || cookie_norm
                .strip_suffix(&target_norm)
                .is_some_and(|prefix| prefix.ends_with('.'))
    }

    // Chromium has implicit direct routes to localhost and link-local destinations.
    // Apply this gate to every request source, including shared and service workers.
    fn public_url(value: &str, socket: bool) -> bool {
        let Ok(url) = tauri::Url::parse(value) else {
            return false;
        };
        if !(matches!(url.scheme(), "http" | "https")
            || socket && matches!(url.scheme(), "ws" | "wss"))
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return false;
        }
        let Some(host) = url.host_str() else {
            return false;
        };
        let host = host.trim_end_matches('.').trim_matches(['[', ']']);
        if host == "localhost"
            || host.ends_with(".localhost")
            || host == "localhost6"
            || host == "localhost6.localdomain6"
        {
            return false;
        }
        use std::net::IpAddr;
        match host.parse::<IpAddr>() {
            Ok(IpAddr::V6(v)) if v.to_ipv4_mapped().is_none() => {
                !(v.is_loopback()
                    || v.is_unspecified()
                    || v.is_unicast_link_local()
                    || v.is_unique_local()
                    || v.is_multicast())
            }
            Ok(ip) => {
                let IpAddr::V4(v) = ip.to_canonical() else {
                    return false;
                };
                !(v.is_loopback()
                    || v.is_private()
                    || v.is_link_local()
                    || v.is_multicast()
                    || v.octets()[0] == 0)
            }
            Err(_) => !host.is_empty(),
        }
    }
    #[derive(Clone, Copy)]
    struct Bounds {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        zoom: f64,
    }
    impl Bounds {
        fn parse(v: &Value) -> Result<Self, String> {
            let number = |key: &str| {
                v[key]
                    .as_f64()
                    .filter(|n| n.is_finite() && n.abs() < 100000.)
                    .ok_or_else(|| err("Invalid bounds"))
            };
            let b = Self {
                x: number("x")?,
                y: number("y")?,
                width: number("width")?,
                height: number("height")?,
                zoom: v["zoom"].as_f64().unwrap_or(1.).clamp(0.25, 1.),
            };
            if b.width < 0. || b.height < 0. {
                return Err(err("Negative size"));
            }
            Ok(b)
        }
        fn rect(self, scale: f64, popup: bool) -> RECT {
            let px = |n: f64| (n * scale).round() as i32;
            RECT {
                left: px(self.x),
                top: px(self.y + if popup { 28f64.min(self.height) } else { 0. }),
                right: px(self.x + self.width),
                bottom: px(self.y + self.height),
            }
        }
    }

    // All COM references live on the Tauri window's STA. Only plain data crosses threads.
    thread_local! {
        static TABS: RefCell<HashMap<String,Rc<Tab>>> = RefCell::new(HashMap::new());
    }
    fn tab(id: &str) -> Option<Rc<Tab>> {
        TABS.with_borrow(|tabs| tabs.get(id).cloned())
    }
    struct OwnedHwnd(HWND);
    impl OwnedHwnd {
        fn create(parent: HWND) -> ComResult<Self> {
            unsafe {
                let hwnd = CreateWindowExW(
                    WINDOW_EX_STYLE::default(),
                    w!("STATIC"),
                    PCWSTR::null(),
                    WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
                    0,
                    0,
                    1,
                    1,
                    Some(parent),
                    None,
                    None,
                    None,
                )?;
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOP),
                    0,
                    0,
                    0,
                    0,
                    SWP_ASYNCWINDOWPOS | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOOWNERZORDER | SWP_NOSIZE,
                );
                Ok(Self(hwnd))
            }
        }
        fn handle(&self) -> HWND {
            self.0
        }
        fn take(mut self) -> HWND {
            let h = self.0;
            self.0 = HWND::default();
            h
        }
    }
    impl Drop for OwnedHwnd {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = DestroyWindow(self.0);
                }
            }
        }
    }

    struct View(ICoreWebView2Controller, HWND);
    impl View {
        fn set_layout(&self, rect: RECT, visible: bool, zoom: f64) -> ComResult<()> {
            // WS_CHILD coordinates are clipped to the parent. Park the entire host
            // outside it without suspending the compositor used by input and preview.
            let width = (rect.right - rect.left).max(1);
            let height = (rect.bottom - rect.top).max(1);
            let (x, y, flags) = if visible {
                (rect.left, rect.top, SWP_NOACTIVATE | SWP_NOOWNERZORDER)
            } else {
                (-width, -height, SWP_NOACTIVATE | SWP_NOZORDER)
            };
            unsafe {
                SetWindowPos(self.1, Some(HWND_TOP), x, y, width, height, flags)?;
                self.0.SetBoundsAndZoomFactor(RECT {
                    left: 0,
                    top: 0,
                    right: width,
                    bottom: height,
                }, zoom)?;
                self.0.SetIsVisible(true)?;
                let _ = ShowWindow(self.1, SW_SHOWNA);
            }
            Ok(())
        }
    }
    impl Drop for View {
        fn drop(&mut self) {
            unsafe {
                let _ = self.0.Close();
                if !self.1.is_invalid() {
                    let _ = DestroyWindow(self.1);
                }
            }
        }
    }
    struct Profile {
        id: String,
        mode: BridgeMode,
        proxy: String,
        env: ICoreWebView2Environment,
    }
    type BridgeReply = oneshot::Sender<Result<Value, (u16, String)>>;
    type DialogWaiter = Weak<RefCell<Option<BridgeReply>>>;

    // An input or evaluation can open a modal before its own COM callback returns.
    fn wake_dialog_waiters(waiters: &mut Vec<(bool, DialogWaiter)>, popup: bool, info: &Value) {
        waiters.retain(|(target, weak)| {
            let Some(slot) = weak.upgrade() else {
                return false;
            };
            if *target != popup {
                return true;
            }
            if let Some(sender) = slot.borrow_mut().take() {
                let _ = sender.send(Ok(json!({"pending_dialog":info,"dialog_popup":popup})));
            }
            false
        });
    }

    struct PendingDialog {
        args: ICoreWebView2ScriptDialogOpeningEventArgs,
        info: Value,
        _finish: Deferral,
    }

    thread_local! {
        static DIALOGS: RefCell<HashMap<(String, bool), PendingDialog>> = RefCell::default();
    }

    fn take_dialog(id: &str, popup: bool) -> Option<PendingDialog> {
        DIALOGS.with_borrow_mut(|dialogs| dialogs.remove(&(id.to_owned(), popup)))
    }

    fn timestamp_ms() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }

    #[derive(Default)]
    struct Diagnostics {
        seq: u64,
        failed_requests: std::collections::VecDeque<Value>,
        downloads: std::collections::VecDeque<Value>,
        active: HashMap<String, ICoreWebView2DownloadOperation>,
    }

    impl Diagnostics {
        fn push(&mut self, mut item: Value, download: bool) {
            self.seq += 1;
            item["seq"] = json!(self.seq);
            item["at"] = json!(timestamp_ms());
            let (ring, limit) = if download {
                (&mut self.downloads, 50)
            } else {
                (&mut self.failed_requests, 100)
            };
            if ring.len() == limit {
                ring.pop_front();
            }
            ring.push_back(item);
        }

        fn snapshot(&self, after: u64) -> Value {
            let recent = |item: &&Value| item["seq"].as_u64().unwrap_or_default() > after;
            json!({"next_seq":self.seq,
                "failed_requests":self.failed_requests.iter().filter(recent).collect::<Vec<_>>(),
                "downloads":self.downloads.iter().filter(recent).collect::<Vec<_>>(),
                "active":self.active.keys().collect::<Vec<_>>()})
        }
    }

    fn safe_download_name(raw: &str) -> String {
        let leaf = raw
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("")
            .trim()
            .trim_end_matches(['.', ' ']);
        if leaf.is_empty() {
            return "download.bin".into();
        }
        leaf.chars()
            .take(100)
            .map(|c| {
                if c.is_control() || "<>:\"|?*".contains(c) {
                    '_'
                } else {
                    c
                }
            })
            .collect()
    }

    fn agent_input_active(until: Option<std::time::Instant>) -> bool {
        until.is_some_and(|deadline| std::time::Instant::now() < deadline)
    }

    fn install_native_events(tab: &Rc<Tab>, core: &ICoreWebView2, popup: bool) -> ComResult<()> {
        unsafe {
            core.Settings()?.SetAreDefaultScriptDialogsEnabled(false)?;
            let mut token = 0;
            let weak = Rc::downgrade(tab);
            core.add_ScriptDialogOpening(&ScriptDialogOpeningEventHandler::create(Box::new(move |_, args| {
                let Some(tab) = weak.upgrade() else { return Ok(()) };
                let args = args.ok_or(E_FAIL)?;
                let finish = Deferral(args.GetDeferral()?);
                let mut kind = COREWEBVIEW2_SCRIPT_DIALOG_KIND_ALERT;
                args.Kind(&mut kind)?;
                let ty = match kind {
                    COREWEBVIEW2_SCRIPT_DIALOG_KIND_CONFIRM => "confirm",
                    COREWEBVIEW2_SCRIPT_DIALOG_KIND_PROMPT => "prompt",
                    COREWEBVIEW2_SCRIPT_DIALOG_KIND_BEFOREUNLOAD => "beforeunload",
                    _ => "alert",
                };
                let mut text = PWSTR::null();
                args.Message(&mut text)?;
                let message = take_pwstr(text);
                args.DefaultText(&mut text)?;
                let info = json!({"id":uuid::Uuid::new_v4().to_string(),"opened_at":timestamp_ms(),
                    "type":ty,"message":message,"default_value":take_pwstr(text)});
                wake_dialog_waiters(&mut tab.dialog_waiters.borrow_mut(),popup,&info);
                let pending = PendingDialog {args, info, _finish: finish};
                drop(DIALOGS.with_borrow_mut(|d| d.insert((tab.id.clone(),popup),pending)));
                tab.notify_nav_completed();
                Ok(())
            })), &mut token)?;
            core.AddScriptToExecuteOnDocumentCreated(
                &HSTRING::from(include_str!("embedded_browser_diag.js")),
                &AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(Box::new(
                    |status, _| status,
                )),
            )?;
            let weak = Rc::downgrade(tab);
            core.cast::<ICoreWebView2_2>()?.add_WebResourceResponseReceived(&WebResourceResponseReceivedEventHandler::create(Box::new(move |_, args| {
                let Some(tab) = weak.upgrade() else { return Ok(()) };
                let args = args.ok_or(E_FAIL)?;
                let response = args.Response()?;
                let mut status = 0;
                response.StatusCode(&mut status)?;
                if status >= 400 {
                    let request = args.Request()?;
                    let mut text = PWSTR::null();
                    request.Uri(&mut text)?;
                    let url = take_pwstr(text);
                    request.Method(&mut text)?;
                    let method = take_pwstr(text);
                    response.ReasonPhrase(&mut text)?;
                    tab.diagnostics.borrow_mut().push(json!({"url":url,"method":method,"status":status,"status_text":take_pwstr(text)}),false);
                }
                Ok(())
            })), &mut token)?;
            let weak = Rc::downgrade(tab);
            core.cast::<ICoreWebView2_4>()?.add_DownloadStarting(&DownloadStartingEventHandler::create(Box::new(move |_, args| {
                let args = args.ok_or(E_FAIL)?;
                args.SetHandled(true)?;
                args.SetCancel(true)?;
                let Some(tab) = weak.upgrade() else { return Ok(()) };
                let mut text = PWSTR::null();
                args.ResultFilePath(&mut text)?;
                let filename = safe_download_name(&take_pwstr(text));
                let id = uuid::Uuid::new_v4().to_string();
                std::fs::create_dir_all(&tab.download_dir).map_err(|_| E_FAIL)?;
                let path = tab.download_dir.join(format!("{id}-{filename}"));
                args.SetResultFilePath(&HSTRING::from(path.as_os_str()))?;
                let op = args.DownloadOperation()?;
                op.Uri(&mut text)?;
                let url = take_pwstr(text);
                op.MimeType(&mut text)?;
                let mime = take_pwstr(text);
                let weak = Rc::downgrade(&tab);
                let key = id.clone();
                op.add_StateChanged(&StateChangedEventHandler::create(Box::new(move |sender,_| {
                    let Some(tab) = weak.upgrade() else { return Ok(()) };
                    let op = sender.ok_or(E_FAIL)?;
                    let mut state = COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS;
                    op.State(&mut state)?;
                    let outcome = match state {
                        COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED => "completed",
                        COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED => "failed",
                        _ => return Ok(())
                    };
                    let mut bytes = -1;
                    let _ = op.TotalBytesToReceive(&mut bytes);
                    let mut diag = tab.diagnostics.borrow_mut();
                    if diag.active.remove(&id).is_some() {
                        diag.push(json!({"id":id,"popup":popup,"filename":filename,"path":path,"url":url,"mime_type":mime,"total_bytes":bytes,"state":outcome}),true);
                    }
                    Ok(())
                })), &mut 0)?;
                tab.diagnostics.borrow_mut().active.insert(key, op);
                args.SetCancel(false)
            })), &mut token)?;
        }
        Ok(())
    }

    struct Tab {
        window: WebviewWindow,
        id: String,
        profile: Rc<Profile>,
        main: View,
        popup: RefCell<Option<View>>,
        bounds: Cell<Bounds>,
        visible: Cell<bool>,
        loading: Cell<bool>,
        revision: Cell<u64>,
        dialog_waiters: RefCell<Vec<(bool, DialogWaiter)>>,
        document_id: Cell<u64>,
        agent_input_until: Cell<Option<std::time::Instant>>,
        diagnostics: RefCell<Diagnostics>,
        download_dir: PathBuf,
        nav_waiters: RefCell<Vec<oneshot::Sender<()>>>,
    }
    impl Tab {
        fn watch_dialog(
            &self,
            popup: bool,
            sender: BridgeReply,
        ) -> Option<Rc<RefCell<Option<BridgeReply>>>> {
            let slot = Rc::new(RefCell::new(Some(sender)));
            let mut waiters = self.dialog_waiters.borrow_mut();
            waiters.retain(|(_, w)| w.strong_count() > 0);
            waiters.push((popup, Rc::downgrade(&slot)));
            let open =
                DIALOGS.with_borrow(|d| d.get(&(self.id.clone(), popup)).map(|p| p.info.clone()));
            if let Some(info) = open {
                wake_dialog_waiters(&mut waiters, popup, &info);
                return None;
            }
            Some(slot)
        }

        fn mark_agent_input(&self, duration: Duration) {
            self.agent_input_until
                .set(Some(std::time::Instant::now() + duration));
        }
        fn is_agent_input_active(&self) -> bool {
            agent_input_active(self.agent_input_until.get())
        }
        // Async IPC calls can arrive out of order during a drag or a stage remount.
        fn accept(&self, revision: Option<u64>) -> bool {
            if let Some(next) = revision {
                if next <= self.revision.get() {
                    return false;
                }
                self.revision.set(next);
            }
            true
        }
        fn layout(&self) -> ComResult<()> {
            let scale = self.window.scale_factor().map_err(|_| E_FAIL)?;
            let bounds = self.bounds.get();
            let show = self.visible.get() && bounds.width >= 1. && bounds.height >= 1.;
            let has_popup = self.popup.borrow().is_some();
            self.main
                .set_layout(bounds.rect(scale, false), show && !has_popup, bounds.zoom)?;
            if let Some(view) = self.popup.borrow().as_ref() {
                view.set_layout(bounds.rect(scale, true), show && bounds.height > 28., 1.)?;
            }
            Ok(())
        }
        fn emit(&self, kind: &str, mut payload: Value) {
            payload["browser_id"] = json!(self.id);
            let _ = self.window.emit_to(
                tauri::EventTarget::webview("main"),
                &format!("crossnode://embedded-browser-{kind}"),
                payload,
            );
        }
        fn popup_state(&self, url: &str) {
            self.emit(
                "popup",
                json!({"open":self.popup.borrow().is_some(),"url":url}),
            );
        }
        fn close_popup(&self) -> ComResult<()> {
            drop(take_dialog(&self.id, true));
            let old = self.popup.take();
            drop(old);
            self.popup_state("");
            self.layout()
        }
        fn notify_nav_completed(&self) {
            let waiters = std::mem::take(&mut *self.nav_waiters.borrow_mut());
            for tx in waiters {
                let _ = tx.send(());
            }
        }
        fn register_nav_waiter(&self) -> oneshot::Receiver<()> {
            let (tx, rx) = oneshot::channel();
            let mut waiters = self.nav_waiters.borrow_mut();
            waiters.retain(|w| !w.is_closed());
            waiters.push(tx);
            rx
        }
        fn live_state_json(&self) -> ComResult<Value> {
            unsafe {
                let core = self.main.0.CoreWebView2()?;
                let mut s = PWSTR::null();
                core.Source(&mut s)?;
                let raw_url = take_pwstr(s);
                let url = if raw_url.trim().is_empty() {
                    "about:blank".to_owned()
                } else {
                    raw_url
                };
                let (mut back, mut forward) = (BOOL::default(), BOOL::default());
                core.CanGoBack(&mut back)?;
                core.CanGoForward(&mut forward)?;
                let mut t = PWSTR::null();
                core.DocumentTitle(&mut t)?;
                let title = take_pwstr(t);
                let (popup_open, popup_url) = if let Some(view) = self.popup.borrow().as_ref() {
                    let mut p = PWSTR::null();
                    let purl = view
                        .0
                        .CoreWebView2()
                        .and_then(|c| {
                            c.Source(&mut p)?;
                            Ok(take_pwstr(p))
                        })
                        .unwrap_or_default();
                    (true, purl)
                } else {
                    (false, String::new())
                };
                Ok(json!({
                    "url": url,
                    "title": title,
                    "can_go_back": back.as_bool(),
                    "can_go_forward": forward.as_bool(),
                    "loading": self.loading.get(),
                    "document_id":self.document_id.get(),
                    "pending_dialog":DIALOGS.with_borrow(|d| d.get(&(self.id.clone(),popup_open)).or_else(|| d.get(&(self.id.clone(),false))).map(|p| p.info.clone())),
                    "dialog_popup":popup_open && DIALOGS.with_borrow(|d| d.contains_key(&(self.id.clone(),true))),
                    "popup_open": popup_open,
                    "popup_url": popup_url,
                }))
            }
        }
        fn target_core(&self, use_popup: bool) -> ComResult<ICoreWebView2> {
            unsafe {
                if use_popup
                    && let Some(view) = self.popup.borrow().as_ref()
                {
                    return view.0.CoreWebView2();
                }
                self.main.0.CoreWebView2()
            }
        }
        fn state(&self, core: &ICoreWebView2, popup: bool) -> ComResult<()> {
            unsafe {
                let mut s = PWSTR::null();
                core.Source(&mut s)?;
                let url = take_pwstr(s);
                if popup {
                    if public_url(&url, false) {
                        self.popup_state(&url)
                    }
                } else {
                    let (mut back, mut forward) = (BOOL::default(), BOOL::default());
                    core.CanGoBack(&mut back)?;
                    core.CanGoForward(&mut forward)?;
                    core.DocumentTitle(&mut s)?;
                    self.emit("state",json!({"url":url,"title":take_pwstr(s),"can_go_back":back.as_bool(),"can_go_forward":forward.as_bool(),"loading":self.loading.get()}));
                }
            }
            Ok(())
        }
    }

    struct Deferral(ICoreWebView2Deferral);
    impl Drop for Deferral {
        fn drop(&mut self) {
            unsafe {
                let _ = self.0.Complete();
            }
        }
    }
    fn new_window(
        weak: Weak<Tab>,
        args: ICoreWebView2NewWindowRequestedEventArgs,
    ) -> ComResult<()> {
        unsafe {
            args.SetHandled(true)?;
            let Some(tab) = weak.upgrade() else {
                return Ok(());
            };
            let mut uri = PWSTR::null();
            args.Uri(&mut uri)?;
            let url = take_pwstr(uri);
            if !public_url(&url, false) || tab.popup.borrow().is_some() {
                return Ok(());
            }
            let deferral = Deferral(args.GetDeferral()?);
            let parent = tab.window.hwnd().map_err(|_| E_FAIL)?;
            let host = OwnedHwnd::create(parent)?;
            let host_handle = host.handle();
            tab.profile.env.CreateCoreWebView2Controller(
                host_handle,
                &CreateCoreWebView2ControllerCompletedHandler::create(Box::new(
                    move |result, controller| {
                        let _finish = deferral;
                        result?;
                        let view = View(controller.ok_or(E_FAIL)?, host.take());
                        let Some(tab) = weak.upgrade() else {
                            return Ok(());
                        };
                        if tab.popup.borrow().is_some() {
                            return Ok(());
                        }
                        install(&tab, &view, true)?;
                        args.SetNewWindow(&view.0.CoreWebView2()?)?;
                        args.SetHandled(true)?;
                        tab.popup.replace(Some(view));
                        tab.popup_state(&url);
                        tab.layout()
                    },
                )),
            )
        }
    }
    fn install(tab: &Rc<Tab>, view: &View, popup: bool) -> ComResult<()> {
        unsafe {
            let core = view.0.CoreWebView2()?;
            let settings = core.Settings()?;
            if tab.profile.mode == BridgeMode::NativeCom {
                install_native_events(tab, &core, popup)?;
            }
            settings.SetAreDefaultContextMenusEnabled(true)?;
            settings.SetAreDevToolsEnabled(false)?;
            settings.SetIsWebMessageEnabled(false)?;
            let mut token = 0;
            let weak = Rc::downgrade(tab);
            core.cast::<ICoreWebView2_18>()?
                .add_LaunchingExternalUriScheme(
                    &LaunchingExternalUriSchemeEventHandler::create(Box::new(|_, args| {
                        args.ok_or(E_FAIL)?.SetCancel(true)
                    })),
                    &mut token,
                )?;
            core.add_NewWindowRequested(
                &NewWindowRequestedEventHandler::create(Box::new(move |_, args| {
                    new_window(weak.clone(), args.ok_or(E_FAIL)?)
                })),
                &mut token,
            )?;
            let weak = Rc::downgrade(tab);
            core.add_WindowCloseRequested(
                &WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
                    if let Some(tab) = weak.upgrade() {
                        if popup {
                            tab.close_popup()?
                        } else {
                            remove(&tab.id);
                        }
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            let weak = Rc::downgrade(tab);
            view.0.add_GotFocus(
                &FocusChangedEventHandler::create(Box::new(move |_, _| {
                    if let Some(tab) = weak.upgrade()
                        && tab.visible.get()
                        && !tab.is_agent_input_active()
                    {
                        tab.emit("focus", json!({}));
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            let weak = Rc::downgrade(tab);
            if !popup {
                let weak = Rc::downgrade(tab);
                core.add_ContentLoading(
                    &ContentLoadingEventHandler::create(Box::new(move |_, _| {
                        if let Some(t) = weak.upgrade() {
                            t.document_id.set(t.document_id.get().wrapping_add(1));
                        }
                        Ok(())
                    })),
                    &mut token,
                )?;
            }
            core.add_NavigationStarting(
                &NavigationStartingEventHandler::create(Box::new(move |sender, args| {
                    let args = args.ok_or(E_FAIL)?;
                    let mut uri = PWSTR::null();
                    args.Uri(&mut uri)?;
                    let url = take_pwstr(uri);
                    if !public_url(&url, false) && url != "about:blank" {
                        return args.SetCancel(true);
                    }
                    if let Some(tab) = weak.upgrade() {
                        if !popup {
                            tab.loading.set(true);
                        }
                        tab.state(&sender.ok_or(E_FAIL)?, popup)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            macro_rules! observe {
                ($add:ident,$handler:ident,$done:expr) => {
                    let weak = Rc::downgrade(tab);
                    core.$add(
                        &$handler::create(Box::new(move |sender, _| {
                            if let Some(tab) = weak.upgrade() {
                                if $done && !popup {
                                    tab.loading.set(false);
                                    tab.notify_nav_completed();
                                }
                                tab.state(&sender.ok_or(E_FAIL)?, popup)?;
                            }
                            Ok(())
                        })),
                        &mut token,
                    )?;
                };
            }
            observe!(
                add_NavigationCompleted,
                NavigationCompletedEventHandler,
                true
            );
            observe!(add_SourceChanged, SourceChangedEventHandler, false);
            observe!(add_HistoryChanged, HistoryChangedEventHandler, false);
            observe!(
                add_DocumentTitleChanged,
                DocumentTitleChangedEventHandler,
                false
            );
            core.cast::<ICoreWebView2_22>()?
                .AddWebResourceRequestedFilterWithRequestSourceKinds(
                    w!("*"),
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                )?;
            let denied =
                tab.profile
                    .env
                    .CreateWebResourceResponse(None, 403, w!("Forbidden"), w!(""))?;
            core.add_WebResourceRequested(
                &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                    let args = args.ok_or(E_FAIL)?;
                    let mut uri = PWSTR::null();
                    args.Request()?.Uri(&mut uri)?;
                    let uri = take_pwstr(uri);
                    if !public_url(&uri, true)
                        && !["blob:", "data:", "about:"]
                            .iter()
                            .any(|p| uri.starts_with(p))
                    {
                        args.SetResponse(&denied)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        }
        Ok(())
    }

    // ---- Native COM Bridge HTTP server & handlers ----

    fn read_istream_all(stream: &IStream) -> ComResult<Vec<u8>> {
        unsafe {
            stream.Seek(0, STREAM_SEEK_SET, None)?;
            let mut out = Vec::new();
            let mut chunk = [0u8; 64 * 1024];
            loop {
                let mut read = 0u32;
                let hr = stream.Read(
                    chunk.as_mut_ptr().cast(),
                    chunk.len() as u32,
                    Some(&mut read),
                );
                if hr.is_err() {
                    return Err(hr.into());
                }
                if read == 0 {
                    break;
                }
                out.extend_from_slice(&chunk[..read as usize]);
                if out.len() > 16 * 1024 * 1024 {
                    return Err(E_FAIL.into());
                }
            }
            Ok(out)
        }
    }

    fn run_main_async<T: Send + 'static>(
        window: &WebviewWindow,
        timeout: Duration,
        work: impl FnOnce(oneshot::Sender<Result<T, (u16, String)>>) + Send + 'static,
    ) -> Result<T, (u16, String)> {
        let (tx, rx) = oneshot::channel();
        window
            .run_on_main_thread(move || work(tx))
            .map_err(|e| (500, err(e)))?;
        wait_with_timeout(timeout, rx)?
    }

    fn wait_with_timeout<T: Send + 'static>(
        timeout: Duration,
        rx: oneshot::Receiver<T>,
    ) -> Result<T, (u16, String)> {
        tauri::async_runtime::block_on(async move {
            tokio::time::timeout(timeout, rx)
                .await
                .map_err(|_| (504, err("WebView2 operation timed out")))?
                .map_err(|_| (500, err("WebView2 callback closed")))
        })
    }

    // Strict compile-time whitelist of in-process WebView2 CDP Input methods.
    // NEVER add Runtime.enable, Page.*, or arbitrary CDP methods here.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum AllowedInputMethod {
        DispatchMouseEvent,
        DispatchKeyEvent,
        InsertText,
    }

    impl AllowedInputMethod {
        fn as_str(self) -> &'static str {
            match self {
                Self::DispatchMouseEvent => "Input.dispatchMouseEvent",
                Self::DispatchKeyEvent => "Input.dispatchKeyEvent",
                Self::InsertText => "Input.insertText",
            }
        }
    }

    #[derive(Clone, Debug, PartialEq)]
    struct InputProtocolStep {
        method: AllowedInputMethod,
        params: Value,
    }

    fn parse_clamped_coord(v: &Value, key: &str) -> Result<f64, (u16, String)> {
        v.get(key)
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite())
            .map(|n| n.clamp(0.0, MAX_INPUT_COORD))
            .ok_or_else(|| (400, err(format!("Invalid or missing coordinate: {key}"))))
    }

    fn parse_clamped_delta(v: &Value, key: &str) -> Result<f64, (u16, String)> {
        match v.get(key) {
            None | Some(Value::Null) => Ok(0.0),
            Some(raw) => raw
                .as_f64()
                .filter(|n| n.is_finite())
                .map(|n| n.clamp(-MAX_WHEEL_DELTA, MAX_WHEEL_DELTA))
                .ok_or_else(|| (400, err(format!("Invalid wheel delta: {key}")))),
        }
    }

    fn parse_modifiers(v: &Value) -> Result<u32, (u16, String)> {
        match v.get("modifiers") {
            None | Some(Value::Null) => Ok(0),
            Some(raw) => raw
                .as_u64()
                .map(|n| (n as u32) & 0x0f)
                .ok_or_else(|| (400, err("Invalid modifiers bitmask"))),
        }
    }

    fn parse_mouse_button(
        v: &Value,
        default_btn: &'static str,
    ) -> Result<(&'static str, u32), (u16, String)> {
        let name = match v.get("button") {
            None | Some(Value::Null) => default_btn,
            Some(raw) => raw
                .as_str()
                .ok_or_else(|| (400, err("Invalid mouse button")))?,
        };
        match name {
            "left" => Ok(("left", 1)),
            "right" => Ok(("right", 2)),
            "middle" => Ok(("middle", 4)),
            _ => Err((400, err("Unsupported mouse button"))),
        }
    }

    fn parse_click_count(v: &Value, default_count: u8) -> Result<u8, (u16, String)> {
        match v.get("click_count") {
            None | Some(Value::Null) => Ok(default_count),
            Some(raw) => raw
                .as_u64()
                .map(|n| n.clamp(1, 3) as u8)
                .ok_or_else(|| (400, err("Invalid click_count"))),
        }
    }

    fn parse_drag_steps(v: &Value) -> Result<u32, (u16, String)> {
        match v.get("steps") {
            None | Some(Value::Null) => Ok(8),
            Some(raw) => raw
                .as_u64()
                .map(|n| n.clamp(2, 24) as u32)
                .ok_or_else(|| (400, err("Invalid drag steps"))),
        }
    }

    fn parse_optional_bounded_str(
        v: &Value,
        key: &str,
        max_chars: usize,
    ) -> Result<Option<String>, (u16, String)> {
        match v.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(raw) => {
                let s = raw
                    .as_str()
                    .ok_or_else(|| (400, err(format!("Invalid string field: {key}"))))?;
                if s.chars().count() > max_chars {
                    return Err((400, err(format!("Field {key} exceeds maximum length"))));
                }
                Ok(Some(s.to_owned()))
            }
        }
    }

    fn parse_windows_vk(v: &Value) -> Result<Option<i32>, (u16, String)> {
        match v.get("windows_virtual_key_code") {
            None | Some(Value::Null) => Ok(None),
            Some(raw) => {
                let n = raw
                    .as_i64()
                    .ok_or_else(|| (400, err("Invalid windows_virtual_key_code")))?;
                if !(0..=0xFFFF).contains(&n) {
                    return Err((400, err("windows_virtual_key_code out of range")));
                }
                Ok(Some(n as i32))
            }
        }
    }

    fn parse_single_input_action(
        item: &Value,
        out: &mut Vec<InputProtocolStep>,
    ) -> Result<(), (u16, String)> {
        if !item.is_object() {
            return Err((400, err("Input action must be a JSON object")));
        }
        let kind = item
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| (400, err("Missing input action kind")))?;

        match kind {
            "click" | "dblclick" | "rightclick" => {
                let x = parse_clamped_coord(item, "x")?;
                let y = parse_clamped_coord(item, "y")?;
                let default_btn = if kind == "rightclick" { "right" } else { "left" };
                let default_count = if kind == "dblclick" { 2 } else { 1 };
                let (button, buttons_mask) = parse_mouse_button(item, default_btn)?;
                let click_count = parse_click_count(item, default_count)?;
                let modifiers = parse_modifiers(item)?;

                out.push(InputProtocolStep {
                    method: AllowedInputMethod::DispatchMouseEvent,
                    params: json!({
                        "type": "mouseMoved",
                        "x": x,
                        "y": y,
                        "button": "none",
                        "buttons": 0,
                        "modifiers": modifiers,
                        "pointerType": "mouse",
                    }),
                });
                for click_index in 1..=click_count {
                    out.push(InputProtocolStep {
                        method: AllowedInputMethod::DispatchMouseEvent,
                        params: json!({
                            "type": "mousePressed",
                            "x": x,
                            "y": y,
                            "button": button,
                            "buttons": buttons_mask,
                            "clickCount": click_index,
                            "modifiers": modifiers,
                            "pointerType": "mouse",
                        }),
                    });
                    out.push(InputProtocolStep {
                        method: AllowedInputMethod::DispatchMouseEvent,
                        params: json!({
                            "type": "mouseReleased",
                            "x": x,
                            "y": y,
                            "button": button,
                            "buttons": 0,
                            "clickCount": click_index,
                            "modifiers": modifiers,
                            "pointerType": "mouse",
                        }),
                    });
                }
                Ok(())
            }
            "hover" => {
                let x = parse_clamped_coord(item, "x")?;
                let y = parse_clamped_coord(item, "y")?;
                let modifiers = parse_modifiers(item)?;
                out.push(InputProtocolStep {
                    method: AllowedInputMethod::DispatchMouseEvent,
                    params: json!({
                        "type": "mouseMoved",
                        "x": x,
                        "y": y,
                        "button": "none",
                        "buttons": 0,
                        "modifiers": modifiers,
                        "pointerType": "mouse",
                    }),
                });
                Ok(())
            }
            "drag" => {
                let from_x = parse_clamped_coord(item, "from_x")?;
                let from_y = parse_clamped_coord(item, "from_y")?;
                let to_x = parse_clamped_coord(item, "to_x")?;
                let to_y = parse_clamped_coord(item, "to_y")?;
                let steps = parse_drag_steps(item)?;
                let modifiers = parse_modifiers(item)?;

                out.push(InputProtocolStep {
                    method: AllowedInputMethod::DispatchMouseEvent,
                    params: json!({
                        "type": "mouseMoved",
                        "x": from_x,
                        "y": from_y,
                        "button": "none",
                        "buttons": 0,
                        "modifiers": modifiers,
                        "pointerType": "mouse",
                    }),
                });
                out.push(InputProtocolStep {
                    method: AllowedInputMethod::DispatchMouseEvent,
                    params: json!({
                        "type": "mousePressed",
                        "x": from_x,
                        "y": from_y,
                        "button": "left",
                        "buttons": 1,
                        "clickCount": 1,
                        "modifiers": modifiers,
                        "pointerType": "mouse",
                    }),
                });
                for step_idx in 1..=steps {
                    let (mx, my) = if step_idx == steps {
                        (to_x, to_y)
                    } else {
                        let t = f64::from(step_idx) / f64::from(steps);
                        (from_x + (to_x - from_x) * t, from_y + (to_y - from_y) * t)
                    };
                    out.push(InputProtocolStep {
                        method: AllowedInputMethod::DispatchMouseEvent,
                        params: json!({
                            "type": "mouseMoved",
                            "x": mx,
                            "y": my,
                            "button": "left",
                            "buttons": 1,
                            "modifiers": modifiers,
                            "pointerType": "mouse",
                        }),
                    });
                }
                out.push(InputProtocolStep {
                    method: AllowedInputMethod::DispatchMouseEvent,
                    params: json!({
                        "type": "mouseReleased",
                        "x": to_x,
                        "y": to_y,
                        "button": "left",
                        "buttons": 0,
                        "clickCount": 1,
                        "modifiers": modifiers,
                        "pointerType": "mouse",
                    }),
                });
                Ok(())
            }
            "wheel" => {
                let x = parse_clamped_coord(item, "x")?;
                let y = parse_clamped_coord(item, "y")?;
                let delta_x = parse_clamped_delta(item, "delta_x")?;
                let delta_y = parse_clamped_delta(item, "delta_y")?;
                let modifiers = parse_modifiers(item)?;
                out.push(InputProtocolStep {
                    method: AllowedInputMethod::DispatchMouseEvent,
                    params: json!({
                        "type": "mouseWheel",
                        "x": x,
                        "y": y,
                        "deltaX": delta_x,
                        "deltaY": delta_y,
                        "modifiers": modifiers,
                        "pointerType": "mouse",
                    }),
                });
                Ok(())
            }
            "insert_text" => {
                let text = item
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or_else(|| (400, err("Missing insert_text text")))?;
                if text.chars().count() > MAX_INSERT_TEXT_CHARS {
                    return Err((400, err("insert_text exceeds maximum character limit")));
                }
                out.push(InputProtocolStep {
                    method: AllowedInputMethod::InsertText,
                    params: json!({ "text": text }),
                });
                Ok(())
            }
            "key" => {
                let key = item
                    .get("key")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| (400, err("Missing key")))?;
                if key.chars().count() > MAX_KEY_STR_CHARS {
                    return Err((400, err("key exceeds maximum length")));
                }
                let code = parse_optional_bounded_str(item, "code", MAX_KEY_STR_CHARS)?;
                let text = parse_optional_bounded_str(item, "text", MAX_KEY_STR_CHARS)?
                    .filter(|s| !s.is_empty());
                let vk = parse_windows_vk(item)?;
                let modifiers = parse_modifiers(item)?;

                let mut down = serde_json::Map::new();
                down.insert(
                    "type".into(),
                    json!(if text.is_some() {
                        "keyDown"
                    } else {
                        "rawKeyDown"
                    }),
                );
                down.insert("key".into(), json!(key));
                down.insert("modifiers".into(), json!(modifiers));
                if let Some(ref c) = code {
                    down.insert("code".into(), json!(c));
                }
                if let Some(ref t) = text {
                    down.insert("text".into(), json!(t));
                    down.insert("unmodifiedText".into(), json!(t));
                }
                if let Some(vk_code) = vk {
                    down.insert("windowsVirtualKeyCode".into(), json!(vk_code));
                    down.insert("nativeVirtualKeyCode".into(), json!(vk_code));
                }

                let mut up = serde_json::Map::new();
                up.insert("type".into(), json!("keyUp"));
                up.insert("key".into(), json!(key));
                up.insert("modifiers".into(), json!(modifiers));
                if let Some(ref c) = code {
                    up.insert("code".into(), json!(c));
                }
                if let Some(vk_code) = vk {
                    up.insert("windowsVirtualKeyCode".into(), json!(vk_code));
                    up.insert("nativeVirtualKeyCode".into(), json!(vk_code));
                }

                out.push(InputProtocolStep {
                    method: AllowedInputMethod::DispatchKeyEvent,
                    params: Value::Object(down),
                });
                out.push(InputProtocolStep {
                    method: AllowedInputMethod::DispatchKeyEvent,
                    params: Value::Object(up),
                });
                Ok(())
            }
            _ => Err((400, err(format!("Unsupported input action kind: {kind}")))),
        }
    }

    fn parse_input_payload(body: &Value) -> Result<Vec<InputProtocolStep>, (u16, String)> {
        let mut steps = Vec::new();
        if let Some(actions) = body.get("actions") {
            let list = actions
                .as_array()
                .ok_or_else(|| (400, err("Input actions must be a JSON array")))?;
            if list.is_empty() {
                return Err((400, err("Input actions array must not be empty")));
            }
            if list.len() > MAX_INPUT_ACTIONS {
                return Err((400, err("Input actions array exceeds 32 steps")));
            }
            for item in list {
                parse_single_input_action(item, &mut steps)?;
            }
        } else {
            parse_single_input_action(body, &mut steps)?;
        }
        Ok(steps)
    }

    fn invoke_whitelisted_input_step(
        window: &WebviewWindow,
        browser_id: &str,
        use_popup: bool,
        step: InputProtocolStep,
        timeout: Duration,
    ) -> Result<bool, (u16, String)> {
        invoke_cdp_method_json(
            window,
            browser_id,
            use_popup,
            step.method.as_str(),
            step.params.to_string(),
            timeout,
        )
        .map(|reply| !reply["pending_dialog"].is_null())
    }

    fn invoke_cdp_method_json(
        window: &WebviewWindow,
        browser_id: &str,
        use_popup: bool,
        method_name: &'static str,
        params_json: String,
        timeout: Duration,
    ) -> Result<Value, (u16, String)> {
        let (tx, rx) = oneshot::channel::<Result<Value, (u16, String)>>();
        let bid = browser_id.to_owned();
        window
            .run_on_main_thread(move || {
                let Some(t) = tab(&bid) else {
                    let _ = tx.send(Err((404, err("Tab not found"))));
                    return;
                };
                let core = match t.target_core(use_popup) {
                    Ok(c) => c,
                    Err(e) => {
                        let _ = tx.send(Err((500, err(e))));
                        return;
                    }
                };
                let tx_slot = if method_name.starts_with("Input.") {
                    let Some(slot) = t.watch_dialog(use_popup, tx) else {
                        return;
                    };
                    t.mark_agent_input(Duration::from_millis(200));
                    slot
                } else {
                    Rc::new(RefCell::new(Some(tx)))
                };
                let cb_slot = tx_slot.clone();
                let call_res = unsafe {
                    core.CallDevToolsProtocolMethod(
                        &HSTRING::from(method_name),
                        &HSTRING::from(params_json),
                        &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                            move |status, data| {
                                if let Some(sender) = cb_slot.borrow_mut().take() {
                                    let out = status.map_err(|e| (500, err(e))).and_then(|_| {
                                        serde_json::from_str(&data).map_err(|e| (500, err(e)))
                                    });
                                    let _ = sender.send(out);
                                }
                                Ok(())
                            },
                        )),
                    )
                };
                if let Err(e) = call_res
                    && let Some(sender) = tx_slot.borrow_mut().take()
                {
                    let _ = sender.send(Err((500, err(e))));
                }
            })
            .map_err(|e| (500, err(e)))?;

        match wait_with_timeout(timeout, rx) {
            Ok(res) => res,
            Err((504, _)) => Err((504, err("WebView2 protocol operation timed out"))),
            Err(error) => Err(error),
        }
    }

    fn capture_tab_preview(
        window: &WebviewWindow,
        browser_id: String,
        use_popup: bool,
        format: COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT,
    ) -> Result<Vec<u8>, (u16, String)> {
        run_main_async(window, Duration::from_secs(15), move |tx| {
            let Some(tab) = tab(&browser_id) else {
                let _ = tx.send(Err((404, err("Tab not found"))));
                return;
            };
            let core = match tab.target_core(use_popup) {
                Ok(c) => c,
                Err(e) => {
                    let _ = tx.send(Err((500, err(e))));
                    return;
                }
            };
            let stream = unsafe { SHCreateMemStream(None) };
            let Some(stream) = stream else {
                let _ = tx.send(Err((500, err("SHCreateMemStream failed"))));
                return;
            };
            let stream_cb = stream.clone();
            let result = unsafe {
                core.CapturePreview(
                    format,
                    &stream,
                    &CapturePreviewCompletedHandler::create(Box::new(move |status| {
                        let out = status
                            .and_then(|_| read_istream_all(&stream_cb))
                            .map_err(|e| (500, err(e)));
                        let _ = tx.send(out);
                        Ok(())
                    })),
                )
            };
            if let Err(e) = result {
                // CapturePreview failed synchronously before taking ownership of handler;
                // tx may have been moved into handler, so dropping it notifies caller.
                let _ = e;
            }
        })
    }

    fn bridge_tab_state(window: &WebviewWindow, browser_id: String) -> Result<Value, (u16, String)> {
        run_main_async(window, Duration::from_secs(5), move |tx| {
            let out = match tab(&browser_id) {
                Some(t) => t.live_state_json().map_err(|e| (500, err(e))),
                None => Err((404, err("Tab not found"))),
            };
            let _ = tx.send(out);
        })
    }

    struct UploadPayload {
        mode: String,
        files: Vec<String>,
        target: String,
        expected_origin: Option<String>,
        x: f64,
        y: f64,
        timeout: Duration,
    }

    fn parse_upload_payload(body: &Value) -> Result<UploadPayload, (u16, String)> {
        let mode = body["mode"].as_str().unwrap_or_default();
        if !matches!(mode, "input" | "file_chooser" | "drop" | "paste") {
            return Err((400, err("Invalid upload mode")));
        }
        let list = body["files"]
            .as_array()
            .filter(|a| a.len() <= 20 && (mode == "input" || !a.is_empty()))
            .ok_or_else(|| (400, err("Invalid upload file count")))?;
        let mut files = Vec::new();
        for item in list {
            let raw = item
                .as_str()
                .ok_or_else(|| (400, err("Invalid upload path")))?;
            let file = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
                format!(r"\\{unc}")
            } else {
                raw.strip_prefix(r"\\?\").unwrap_or(raw).to_owned()
            };
            let path = std::path::Path::new(&file);
            let name = path
                .file_name()
                .and_then(|v| v.to_str())
                .unwrap_or_default()
                .trim_end_matches(['.', ' '])
                .to_ascii_lowercase();
            if !path.is_absolute()
                || name.starts_with(".env")
                || name.contains(':')
                || matches!(
                    name.as_str(),
                    ".npmrc" | ".netrc" | "id_rsa" | "id_ed25519" | "id_ecdsa" | "id_dsa"
                )
                || [".pem", ".key", ".p12", ".pfx"]
                    .iter()
                    .any(|ext| name.ends_with(ext))
                || !std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_file())
            {
                return Err((
                    400,
                    err("Expected a regular, non-sensitive absolute upload file"),
                ));
            }
            files.push(file);
        }
        let target = body["target_script"].as_str().unwrap_or_default();
        let coord = |key: &str| {
            body[key]
                .as_f64()
                .filter(|n| n.is_finite())
                .map(|n| n.clamp(0., MAX_INPUT_COORD))
                .ok_or_else(|| (400, err("Missing chooser coordinates")))
        };
        let (x, y) = if mode == "file_chooser" {
            (coord("click_x")?, coord("click_y")?)
        } else {
            if target.trim().is_empty() || target.len() > 32768 {
                return Err((400, err("Invalid upload target")));
            }
            (0., 0.)
        };
        Ok(UploadPayload {
            mode: mode.to_owned(),
            files,
            target: target.to_owned(),
            expected_origin: body["expected_origin"].as_str().map(str::to_owned),
            x,
            y,
            timeout: Duration::from_millis(
                body["timeout_ms"]
                    .as_u64()
                    .unwrap_or(5000)
                    .clamp(1000, 15000),
            ),
        })
    }

    // Receivers are apartment-bound. Keep the exact receiver alive until cleanup, even if the popup closes.
    thread_local! {
        static CHOOSERS: RefCell<std::collections::HashMap<String, (ICoreWebView2DevToolsProtocolEventReceiver, i64)>> = RefCell::default();
    }

    fn upload_files(
        window: &WebviewWindow,
        id: &str,
        popup: bool,
        p: UploadPayload,
    ) -> Result<Value, (u16, String)> {
        let call = |method, params: Value| {
            invoke_cdp_method_json(window, id, popup, method, params.to_string(), p.timeout)
        };
        if p.mode == "file_chooser" {
            let bid = id.to_owned();
            let key = bid.clone();
            let (send, event) = oneshot::channel();
            run_main_async(window, p.timeout, move |ready| {
                let result = (|| unsafe {
                    let t = tab(&bid).ok_or_else(|| (404, err("Tab not found")))?;
                    let receiver = t
                        .target_core(popup)
                        .and_then(|c| {
                            c.GetDevToolsProtocolEventReceiver(w!("Page.fileChooserOpened"))
                        })
                        .map_err(|e| (500, err(e)))?;
                    let mut token = 0;
                    let mut sender = Some(send);
                    let handler = DevToolsProtocolEventReceivedEventHandler::create(Box::new(
                        move |_, args| {
                            if let Some(args) = args
                                && let Some(tx) = sender.take()
                            {
                                let mut ptr = PWSTR::null();
                                args.ParameterObjectAsJson(&mut ptr)?;
                                let _ = tx.send(take_pwstr(ptr));
                            }
                            Ok(())
                        },
                    ));
                    CHOOSERS.with(|map| {
                        let mut map = map.borrow_mut();
                        if map.contains_key(&bid) {
                            return Err((409, err("File chooser already active")));
                        }
                        receiver
                            .add_DevToolsProtocolEventReceived(&handler, &mut token)
                            .map_err(|e| (500, err(e)))?;
                        map.insert(bid.clone(), (receiver, token));
                        Ok(())
                    })
                })();
                if ready.send(result).is_err_and(|r| r.is_ok()) {
                    remove_chooser(&bid);
                }
            })?;
            let result = (|| {
                call("Page.enable", json!({}))?;
                call(
                    "Page.setInterceptFileChooserDialog",
                    json!({"enabled":true}),
                )?;
                for kind in ["mouseMoved", "mousePressed", "mouseReleased"] {
                    let mut params = json!({"type":kind,"x":p.x,"y":p.y});
                    if kind != "mouseMoved" {
                        params["button"] = json!("left");
                        params["clickCount"] = json!(1);
                    }
                    if !call("Input.dispatchMouseEvent", params)?["pending_dialog"].is_null() {
                        return Err((409, err("Browser dialog pending")));
                    }
                }
                let data = wait_with_timeout(p.timeout, event)?;
                // A trusted click may navigate before the chooser event arrives.
                if let Some(origin) = p.expected_origin.as_deref() {
                    let current = call(
                        "Runtime.evaluate",
                        json!({"expression":"location.origin","returnByValue":true}),
                    )?;
                    if current["result"]["value"].as_str() != Some(origin) {
                        return Err((409, err("File chooser destination changed")));
                    }
                }
                let node = serde_json::from_str::<Value>(&data)
                    .ok()
                    .and_then(|v| v["backendNodeId"].as_u64())
                    .ok_or_else(|| (400, err("No file input in chooser event")))?;
                call(
                    "DOM.setFileInputFiles",
                    json!({"backendNodeId":node,"files":p.files}),
                )
            })();
            let disabled = call(
                "Page.setInterceptFileChooserDialog",
                json!({"enabled":false}),
            );
            let removed = run_main_async(window, p.timeout, move |tx| {
                remove_chooser(&key);
                let _ = tx.send(Ok(()));
            });
            result?;
            disabled?;
            removed?;
        } else {
            let input = p.mode == "input";
            let expression = if input {
                p.target.as_str()
            } else {
                "(() => { const i=document.createElement('input'); i.type='file'; i.multiple=true; return i; })()"
            };
            let evaluated = call(
                "Runtime.evaluate",
                json!({"expression":expression,"returnByValue":false,"userGesture":true}),
            )?;
            let object = evaluated["result"]["objectId"]
                .as_str()
                .ok_or_else(|| (400, err("Upload target unavailable")))?;
            let result = (|| {
                call(
                    "DOM.setFileInputFiles",
                    json!({"objectId":object,"files":p.files}),
                )?;
                let mime_table = "{jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp',gif:'image/gif',avif:'image/avif',svg:'image/svg+xml',heic:'image/heic',pdf:'application/pdf',md:'text/markdown',txt:'text/plain',csv:'text/csv',json:'application/json',ts:'text/plain',tsx:'text/plain',mts:'text/plain',cts:'text/plain',js:'text/plain',jsx:'text/plain',mjs:'text/plain',cjs:'text/plain',py:'text/plain',rs:'text/plain',go:'text/plain',java:'text/plain',kt:'text/plain',swift:'text/plain',c:'text/plain',cc:'text/plain',cpp:'text/plain',h:'text/plain',hpp:'text/plain',cs:'text/plain',rb:'text/plain',php:'text/plain',sh:'text/plain',bash:'text/plain',zsh:'text/plain',ps1:'text/plain',bat:'text/plain',cmd:'text/plain',yaml:'text/plain',yml:'text/plain',toml:'text/plain',ini:'text/plain',conf:'text/plain',sql:'text/plain',graphql:'text/plain',proto:'text/plain',vue:'text/plain',svelte:'text/plain',log:'text/plain',css:'text/css',scss:'text/plain',less:'text/plain',html:'text/html',htm:'text/html',xml:'application/xml',mp4:'video/mp4',webm:'video/webm',mov:'video/quicktime',mp3:'audio/mpeg',wav:'audio/wav',zip:'application/zip',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation'}";
                let function = if input {
                    format!(
                        r#"function(){{
                            const types={mime_table};
                            let rewrite=false;
                            for(const f of this.files){{
                                const t=types[f.name.split('.').pop().toLowerCase()];
                                if(t && t!==f.type){{rewrite=true;break;}}
                            }}
                            if(rewrite){{
                                const data=new DataTransfer();
                                for(const f of this.files){{
                                    const t=types[f.name.split('.').pop().toLowerCase()];
                                    data.items.add(t && t!==f.type ? new File([f],f.name,{{type:t,lastModified:f.lastModified}}) : f);
                                }}
                                this.files=data.files;
                            }}
                            for(const type of ['input','change'])this.dispatchEvent(new Event(type,{{bubbles:true,composed:true}}));
                        }}"#
                    )
                } else {
                    format!(
                        r#"function(mode){{
                            const el=(TARGET);
                            if(!el) throw Error('Upload target unavailable');
                            const types={mime_table};
                            const data=new DataTransfer();
                            for(const f of this.files){{
                                const type=types[f.name.split('.').pop().toLowerCase()];
                                data.items.add(type && type!==f.type ? new File([f],f.name,{{type,lastModified:f.lastModified}}) : f);
                            }}
                            const r=el.getBoundingClientRect();
                            const opts={{bubbles:true,cancelable:true,composed:true,clientX:r.left+r.width/2,clientY:r.top+r.height/2}};
                            if(mode==='paste')el.dispatchEvent(new ClipboardEvent('paste',{{...opts,clipboardData:data}}));
                            else for(const type of ['dragenter','dragover','drop'])el.dispatchEvent(new DragEvent(type,{{...opts,dataTransfer:data}}));
                        }}"#
                    ).replace("TARGET",&p.target)
                };
                let response = call(
                    "Runtime.callFunctionOn",
                    json!({"objectId":object,"functionDeclaration":function,"arguments":[{"value":p.mode}],"userGesture":true}),
                )?;
                if response.get("exceptionDetails").is_some() {
                    return Err((400, err("Upload dispatch failed")));
                }
                Ok(())
            })();
            let _ = call("Runtime.releaseObject", json!({"objectId":object}));
            result?;
        }
        Ok(json!({"ok":true}))
    }

    fn remove_chooser(id: &str) {
        if let Some((receiver, token)) = CHOOSERS.with(|map| map.borrow_mut().remove(id)) {
            let _ = unsafe { receiver.remove_DevToolsProtocolEventReceived(token) };
        }
    }

    fn parse_dialog_payload(body: &Value) -> Result<(bool, Option<String>), (u16, String)> {
        let accept = body["accept"]
            .as_bool()
            .ok_or_else(|| (400, err("Missing boolean accept")))?;
        let prompt = body
            .get("prompt_text")
            .map(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| (400, err("Invalid prompt_text")))
            })
            .transpose()?;
        Ok((accept, prompt))
    }

    fn parse_emulate_payload(
        body: &Value,
    ) -> Result<(Option<Value>, Option<Value>), (u16, String)> {
        let media = match body.get("color_scheme") {
            None => None,
            Some(Value::Null) => Some(json!({"features":[]})),
            Some(v) => Some(match v.as_str() {
                Some("dark" | "light") => {
                    json!({"features":[{"name":"prefers-color-scheme","value":v}]})
                }
                Some("no-preference") => json!({"features":[]}),
                _ => return Err((400, err("Invalid color_scheme"))),
            }),
        };
        let number = |key: &str, default: f64| {
            body.get(key).map_or(Ok(default), |v| {
                v.as_f64().ok_or_else(|| (400, format!("Invalid {key}")))
            })
        };
        let metrics = if ["width", "height", "device_scale_factor", "is_mobile"]
            .iter()
            .any(|k| body.get(k).is_some())
        {
            let mobile = body.get("is_mobile").map_or(Ok(false), |v| {
                v.as_bool().ok_or_else(|| (400, err("Invalid is_mobile")))
            })?;
            Some(
                json!({"width":number("width",1280.)?.clamp(240.,3840.) as u32,
                "height":number("height",720.)?.clamp(240.,3840.) as u32,
                "deviceScaleFactor":number("device_scale_factor",1.)?.clamp(0.5,4.),"mobile":mobile}),
            )
        } else {
            None
        };
        Ok((metrics, media))
    }

    fn dispatch_bridge_endpoint(
        window: &WebviewWindow,
        path: &str,
        body: &Value,
    ) -> Result<Value, (u16, String)> {
        if path == "/v1/health" {
            return Ok(json!({"ok": true}));
        }
        let browser_id = body["browser_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| (400, err("Missing browser_id")))?
            .to_owned();

        match path {
            "/v1/ensure" => {
                // Only reserve a blank native controller. Derive the profile path
                // in the shell and serialize creation with UI requests.
                let profile = body["profile_id"].as_str().unwrap_or_default().to_owned();
                let bounds = body["bounds"].clone();
                let win = window.clone();
                let (tx, rx) = oneshot::channel();
                tauri::async_runtime::spawn(async move {
                    let manager = win.state::<EmbeddedBrowserManager>();
                    let dir = manager.root.join(&profile);
                    // Dropping a queued request also drops its creation future.
                    let mut tx = tx;
                    tokio::select! {
                        _ = tx.closed() => {}
                        result = ensure_tab(
                            win.clone(), &manager, browser_id, profile, dir, None, None,
                            bounds, Some("native_com".into()),
                        ) => { let _ = tx.send(result.map_err(|e| (500, e))); }
                    }
                });
                wait_with_timeout(Duration::from_secs(20), rx)?
            }
            "/v1/dialog" => {
                let (accept, prompt) = parse_dialog_payload(body)?;
                let popup = body["use_popup"].as_bool().unwrap_or(false);
                let bid = browser_id.clone();
                run_main_async(window, Duration::from_secs(5), move |tx| {
                    let result = take_dialog(&bid, popup)
                        .ok_or_else(|| (409, err("No pending dialog")))
                        .and_then(|pending| unsafe {
                            if accept {
                                if pending.info["type"] == "prompt"
                                    && let Some(text) = prompt
                                {
                                    pending
                                        .args
                                        .SetResultText(&HSTRING::from(text))
                                        .map_err(|e| (500, err(e)))?;
                                }
                                pending.args.Accept().map_err(|e| (500, err(e)))?;
                            }
                            Ok(())
                        });
                    let _ = tx.send(result);
                })?;
                Ok(json!({"ok":true,"handled":true,"state":bridge_tab_state(window,browser_id)?}))
            }
            "/v1/diagnostics" => {
                let after = body["after_seq"].as_u64().unwrap_or_default();
                run_main_async(window, Duration::from_secs(5), move |tx| {
                    let _ = tx.send(
                        tab(&browser_id)
                            .map(|t| t.diagnostics.borrow().snapshot(after))
                            .ok_or_else(|| (404, err("Tab not found"))),
                    );
                })
            }
            "/v1/emulate" => {
                let (metrics, media) = parse_emulate_payload(body)?;
                let popup = body["use_popup"].as_bool().unwrap_or(false);
                for (method, params) in [
                    ("Emulation.setDeviceMetricsOverride", metrics),
                    ("Emulation.setEmulatedMedia", media),
                ] {
                    if let Some(params) = params {
                        invoke_cdp_method_json(
                            window,
                            &browser_id,
                            popup,
                            method,
                            params.to_string(),
                            Duration::from_secs(5),
                        )?;
                    }
                }
                Ok(json!({"ok":true,"state":bridge_tab_state(window,browser_id)?}))
            }
            "/v1/upload" => upload_files(
                window,
                &browser_id,
                body["use_popup"].as_bool().unwrap_or(false),
                parse_upload_payload(body)?,
            ),
            "/v1/state" => bridge_tab_state(window, browser_id),
            "/v1/navigate" => {
                let url = body["url"]
                    .as_str()
                    .ok_or_else(|| (400, err("Missing url")))?
                    .to_owned();
                if !public_url(&url, false) && url != "about:blank" {
                    return Err((400, err("Invalid navigation URL")));
                }
                let expect_non_blank = url != "about:blank";
                let wait_ms = body["wait_ms"].as_u64().unwrap_or(15_000).clamp(100, 45_000);
                let bid = browser_id.clone();
                let nav_rx = run_main_async(window, Duration::from_secs(5), move |tx| {
                    let Some(t) = tab(&bid) else {
                        let _ = tx.send(Err((404, err("Tab not found"))));
                        return;
                    };
                    let rx = t.register_nav_waiter();
                    let nav = unsafe {
                        t.main
                            .0
                            .CoreWebView2()
                            .and_then(|c| c.Navigate(&HSTRING::from(url)))
                    };
                    let _ = tx.send(nav.map(|_| rx).map_err(|e| (500, err(e))));
                })?;
                let deadline = std::time::Instant::now() + Duration::from_millis(wait_ms);
                let mut current_rx = nav_rx;
                let mut stale_grace_used = false;
                loop {
                    let remain = deadline.saturating_duration_since(std::time::Instant::now());
                    if remain.is_zero() {
                        break;
                    }
                    let _ = wait_with_timeout(remain, current_rx);
                    if !expect_non_blank {
                        break;
                    }
                    let state = bridge_tab_state(window, browser_id.clone())?;
                    let cur_url = state["url"].as_str().unwrap_or("");
                    let still_loading = state["loading"].as_bool().unwrap_or(false);
                    if !state["pending_dialog"].is_null()
                        || (!cur_url.is_empty() && cur_url != "about:blank")
                    {
                        return Ok(state);
                    }
                    if !still_loading {
                        if stale_grace_used {
                            return Ok(state);
                        }
                        stale_grace_used = true;
                        let bid2 = browser_id.clone();
                        let next_rx = run_main_async(window, Duration::from_secs(2), move |tx| {
                            let Some(t) = tab(&bid2) else {
                                let _ = tx.send(Err((404, err("Tab not found"))));
                                return;
                            };
                            let _ = tx.send(Ok(t.register_nav_waiter()));
                        })?;
                        let grace = deadline
                            .saturating_duration_since(std::time::Instant::now())
                            .min(Duration::from_millis(500));
                        if grace.is_zero() {
                            return Ok(state);
                        }
                        if wait_with_timeout(grace, next_rx).is_ok() {
                            let post = bridge_tab_state(window, browser_id.clone())?;
                            let post_url = post["url"].as_str().unwrap_or("");
                            if !post_url.is_empty() && post_url != "about:blank" {
                                return Ok(post);
                            }
                            if !post["loading"].as_bool().unwrap_or(false) {
                                return Ok(post);
                            }
                        } else {
                            let post = bridge_tab_state(window, browser_id.clone())?;
                            let post_url = post["url"].as_str().unwrap_or("");
                            if !post_url.is_empty() && post_url != "about:blank" {
                                return Ok(post);
                            }
                            if !post["loading"].as_bool().unwrap_or(false) {
                                return Ok(post);
                            }
                        }
                    }
                    let bid2 = browser_id.clone();
                    current_rx = run_main_async(window, Duration::from_secs(2), move |tx| {
                        let Some(t) = tab(&bid2) else {
                            let _ = tx.send(Err((404, err("Tab not found"))));
                            return;
                        };
                        let _ = tx.send(Ok(t.register_nav_waiter()));
                    })?;
                }
                bridge_tab_state(window, browser_id)
            }
            "/v1/nav" => {
                let op = body["op"]
                    .as_str()
                    .ok_or_else(|| (400, err("Missing nav op")))?
                    .to_owned();
                if !matches!(op.as_str(), "back" | "forward" | "reload" | "stop") {
                    return Err((400, err("Unsupported nav op")));
                }
                let wait_ms = body["wait_ms"].as_u64().unwrap_or(10_000).clamp(100, 30_000);
                let bid = browser_id.clone();
                let maybe_rx = run_main_async(window, Duration::from_secs(5), move |tx| {
                    let Some(t) = tab(&bid) else {
                        let _ = tx.send(Err((404, err("Tab not found"))));
                        return;
                    };
                    let out = (|| -> ComResult<Option<oneshot::Receiver<()>>> {
                        unsafe {
                            let core = t.main.0.CoreWebView2()?;
                            match op.as_str() {
                                "back" => {
                                    let mut can = BOOL::default();
                                    core.CanGoBack(&mut can)?;
                                    if can.as_bool() {
                                        let rx = t.register_nav_waiter();
                                        core.GoBack()?;
                                        Ok(Some(rx))
                                    } else {
                                        Ok(None)
                                    }
                                }
                                "forward" => {
                                    let mut can = BOOL::default();
                                    core.CanGoForward(&mut can)?;
                                    if can.as_bool() {
                                        let rx = t.register_nav_waiter();
                                        core.GoForward()?;
                                        Ok(Some(rx))
                                    } else {
                                        Ok(None)
                                    }
                                }
                                "reload" => {
                                    let rx = t.register_nav_waiter();
                                    core.Reload()?;
                                    Ok(Some(rx))
                                }
                                "stop" => {
                                    core.Stop()?;
                                    t.loading.set(false);
                                    t.notify_nav_completed();
                                    Ok(None)
                                }
                                _ => Err(E_FAIL.into()),
                            }
                        }
                    })()
                    .map_err(|e| (500, err(e)));
                    let _ = tx.send(out);
                })?;
                if let Some(rx) = maybe_rx {
                    let _ = wait_with_timeout(Duration::from_millis(wait_ms), rx);
                }
                bridge_tab_state(window, browser_id)
            }
            "/v1/eval" => {
                let script = body["script"]
                    .as_str()
                    .ok_or_else(|| (400, err("Missing script")))?
                    .to_owned();
                let use_popup = body["use_popup"].as_bool().unwrap_or(false);
                run_main_async(window, Duration::from_secs(15), move |tx| {
                    let Some(t) = tab(&browser_id) else {
                        let _ = tx.send(Err((404, err("Tab not found"))));
                        return;
                    };
                    let core = match t.target_core(use_popup) {
                        Ok(c) => c,
                        Err(e) => {
                            let _ = tx.send(Err((500, err(e))));
                            return;
                        }
                    };
                    let Some(slot) = t.watch_dialog(use_popup, tx) else {
                        return;
                    };
                    let _ = unsafe {
                        core.ExecuteScript(
                            &HSTRING::from(script),
                            &ExecuteScriptCompletedHandler::create(Box::new(
                                move |status, data| {
                                    if let Some(tx) = slot.borrow_mut().take() {
                                        let out = status
                                            .map(|_| json!({"result_json":data}))
                                            .map_err(|e| (500, err(e)));
                                        let _ = tx.send(out);
                                    }
                                    Ok(())
                                },
                            )),
                        )
                    };
                })
            }
            "/v1/screenshot" => {
                let format = body["format"].as_str().unwrap_or("auto");
                let use_popup = body["use_popup"].as_bool().unwrap_or(false);
                let full_page = body["full_page"].as_bool().unwrap_or(false);
                if full_page {
                    let fmt = match format {
                        "auto" | "png" => "png",
                        "jpeg" => "jpeg",
                        _ => return Err((400, err("Unsupported screenshot format"))),
                    };
                    let mut params =
                        json!({"format":fmt,"captureBeyondViewport":true,"fromSurface":true});
                    if fmt == "jpeg" {
                        params["quality"] = json!(85);
                    }
                    let result = invoke_cdp_method_json(
                        window,
                        &browser_id,
                        use_popup,
                        "Page.captureScreenshot",
                        params.to_string(),
                        Duration::from_secs(15),
                    )?;
                    let data = result["data"]
                        .as_str()
                        .ok_or_else(|| (500, err("Missing screenshot data")))?;
                    let len = data.trim_end_matches('=').len() * 3 / 4;
                    return Ok(
                        json!({"base64":data,"mime_type":format!("image/{fmt}"),"bytes":len}),
                    );
                }
                let (bytes, mime_type) = match format {
                    "png" => (
                        capture_tab_preview(
                            window,
                            browser_id,
                            use_popup,
                            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                        )?,
                        "image/png",
                    ),
                    "jpeg" => (
                        capture_tab_preview(
                            window,
                            browser_id,
                            use_popup,
                            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
                        )?,
                        "image/jpeg",
                    ),
                    "auto" => {
                        let png = capture_tab_preview(
                            window,
                            browser_id.clone(),
                            use_popup,
                            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                        )?;
                        if png.len() > AUTO_PNG_SOFT_LIMIT {
                            match capture_tab_preview(
                                window,
                                browser_id,
                                use_popup,
                                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
                            ) {
                                Ok(jpeg) if jpeg.len() < png.len() => (jpeg, "image/jpeg"),
                                _ => (png, "image/png"),
                            }
                        } else {
                            (png, "image/png")
                        }
                    }
                    _ => return Err((400, err("Unsupported screenshot format"))),
                };
                let len = bytes.len();
                Ok(json!({
                    "base64": encode_base64(&bytes),
                    "mime_type": mime_type,
                    "bytes": len,
                }))
            }
            "/v1/input" => {
                let use_popup = body["use_popup"].as_bool().unwrap_or(false);
                let steps = parse_input_payload(body)?;
                let deadline = std::time::Instant::now() + Duration::from_secs(15);
                for step in steps {
                    let remain = deadline.saturating_duration_since(std::time::Instant::now());
                    if remain.is_zero() {
                        return Err((504, err("WebView2 input sequence timed out")));
                    }
                    if invoke_whitelisted_input_step(
                        window,
                        &browser_id,
                        use_popup,
                        step,
                        remain.min(Duration::from_secs(5)),
                    )? {
                        break;
                    }
                }
                let state = bridge_tab_state(window, browser_id)?;
                Ok(json!({ "ok": true, "state": state }))
            }
            "/v1/close" => {
                run_main_async(window, Duration::from_secs(5), move |tx| {
                    remove(&browser_id);
                    let _ = tx.send(Ok(()));
                })?;
                Ok(json!({ "closed": true }))
            }
            _ => Err((404, err("Unknown endpoint"))),
        }
    }

    fn status_text(code: u16) -> &'static str {
        match code {
            200 => "OK",
            400 => "Bad Request",
            403 => "Forbidden",
            404 => "Not Found",
            405 => "Method Not Allowed",
            409 => "Conflict",
            413 => "Payload Too Large",
            503 => "Service Unavailable",
            504 => "Gateway Timeout",
            _ => "Internal Server Error",
        }
    }

    fn write_http_json(
        stream: &mut TcpStream,
        code: u16,
        reason: &str,
        body: &Value,
    ) -> std::io::Result<()> {
        let payload = body.to_string();
        let header = format!(
            "HTTP/1.1 {code} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
            payload.len()
        );
        stream.write_all(header.as_bytes())?;
        stream.write_all(payload.as_bytes())?;
        stream.flush()
    }

    fn handle_bridge_connection(
        mut stream: TcpStream,
        window: &WebviewWindow,
        expected_token: &str,
    ) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));

        let Ok(cloned) = stream.try_clone() else {
            return;
        };
        let mut reader = BufReader::new(cloned);

        let mut request_line = String::new();
        if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
            return;
        }
        let mut parts = request_line.split_whitespace();
        let method = parts.next().unwrap_or("");
        let raw_path = parts.next().unwrap_or("");
        let path = raw_path.split('?').next().unwrap_or(raw_path);

        let mut headers = HashMap::new();
        let mut total_header_bytes = request_line.len();
        loop {
            let mut line = String::new();
            let n = match reader.read_line(&mut line) {
                Ok(n) => n,
                Err(_) => return,
            };
            if n == 0 || line == "\r\n" || line == "\n" {
                break;
            }
            total_header_bytes += n;
            if total_header_bytes > MAX_BRIDGE_HEADER_BYTES {
                let _ = write_http_json(
                    &mut stream,
                    400,
                    "Bad Request",
                    &json!({"ok": false, "error": "Headers too large"}),
                );
                return;
            }
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
            }
        }

        if !verify_bearer_auth(headers.get("authorization").map(String::as_str), expected_token) {
            let _ = write_http_json(
                &mut stream,
                403,
                "Forbidden",
                &json!({"ok": false, "error": "Forbidden"}),
            );
            return;
        }

        if method != "POST" {
            let _ = write_http_json(
                &mut stream,
                405,
                "Method Not Allowed",
                &json!({"ok": false, "error": "Method Not Allowed"}),
            );
            return;
        }

        let content_length: usize = match headers.get("content-length") {
            Some(v) => match v.parse() {
                Ok(n) => n,
                Err(_) => {
                    let _ = write_http_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        &json!({"ok": false, "error": "Invalid Content-Length"}),
                    );
                    return;
                }
            },
            None => 0,
        };
        if content_length > MAX_BRIDGE_BODY_BYTES {
            let _ = write_http_json(
                &mut stream,
                413,
                "Payload Too Large",
                &json!({"ok": false, "error": "Payload Too Large"}),
            );
            return;
        }

        let body_value: Value = if content_length == 0 {
            json!({})
        } else {
            let mut buf = vec![0u8; content_length];
            if reader.read_exact(&mut buf).is_err() {
                let _ = write_http_json(
                    &mut stream,
                    400,
                    "Bad Request",
                    &json!({"ok": false, "error": "Incomplete request body"}),
                );
                return;
            }
            match serde_json::from_slice(&buf) {
                Ok(v) => v,
                Err(_) => {
                    let _ = write_http_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        &json!({"ok": false, "error": "Invalid JSON body"}),
                    );
                    return;
                }
            }
        };

        match dispatch_bridge_endpoint(window, path, &body_value) {
            Ok(data) => {
                let _ = write_http_json(&mut stream, 200, "OK", &data);
            }
            Err((code, message)) => {
                let _ = write_http_json(
                    &mut stream,
                    code,
                    status_text(code),
                    &json!({"ok": false, "error": message}),
                );
            }
        }
    }

    type Reply = oneshot::Sender<Result<String, String>>;
    fn target(tab: Rc<Tab>, reply: Reply) -> ComResult<()> {
        unsafe {
            tab.main.0.CoreWebView2()?.CallDevToolsProtocolMethod(
                w!("Target.getTargetInfo"),
                w!("{}"),
                &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                    move |status, data| {
                        let result = status.map_err(err).and_then(|_| {
                            let info: Value = serde_json::from_str(&data).map_err(err)?;
                            info["targetInfo"]["targetId"]
                                .as_str()
                                .map(String::from)
                                .ok_or_else(|| err("Missing target"))
                        });
                        let _ = reply.send(result);
                        Ok(())
                    },
                )),
            )
        }
    }
    struct Create {
        window: WebviewWindow,
        id: String,
        bounds: Bounds,
        url: Option<String>,
        mode: BridgeMode,
        reply: Reply,
    }
    impl Create {
        fn controller(self, profile: Rc<Profile>) -> ComResult<()> {
            let parent = self.window.hwnd().map_err(|_| E_FAIL)?;
            let host = OwnedHwnd::create(parent)?;
            let host_handle = host.handle();
            let mode = self.mode;
            unsafe {
                profile.env.clone().CreateCoreWebView2Controller(
                    host_handle,
                    &CreateCoreWebView2ControllerCompletedHandler::create(Box::new(
                        move |status, controller| {
                            status?;
                            let main = View(controller.ok_or(E_FAIL)?, host.take());
                            if self.reply.is_closed() || self.window.hwnd().is_err() {
                                return Ok(());
                            }
                            let tab = Rc::new(Tab {
                                window: self.window,
                                dialog_waiters: RefCell::default(),
                                document_id: Cell::new(0),
                                agent_input_until: Cell::new(None),
                                diagnostics: RefCell::default(),
                                download_dir: std::env::temp_dir()
                                    .join("crossnode-webview-downloads")
                                    .join(&self.id)
                                    .join(uuid::Uuid::new_v4().to_string()),
                                id: self.id,
                                profile,
                                main,
                                popup: RefCell::default(),
                                bounds: Cell::new(self.bounds),
                                visible: Cell::new(false),
                                loading: Cell::new(false),
                                revision: Cell::new(0),
                                nav_waiters: RefCell::default(),
                            });
                            install(&tab, &tab.main, false)?;
                            tab.layout()?;
                            if let Some(url) = self.url {
                                tab.main.0.CoreWebView2()?.Navigate(&HSTRING::from(url))?;
                            }
                            TABS.with_borrow_mut(|tabs| tabs.insert(tab.id.clone(), tab.clone()));
                            match mode {
                                BridgeMode::NativeCom => {
                                    let _ = self.reply.send(Ok(tab.id.clone()));
                                    Ok(())
                                }
                                BridgeMode::Cdp => target(tab, self.reply),
                            }
                        },
                    )),
                )
            }
        }
        fn start(self, id: String, dir: PathBuf, proxy: String) -> ComResult<()> {
            let mode = self.mode;
            if let Some(existing) = tab(&self.id) {
                if existing.profile.id != id
                    || existing.profile.mode != mode
                    || existing.profile.proxy != proxy
                {
                    return Err(E_FAIL.into());
                }
                return match mode {
                    BridgeMode::NativeCom => {
                        let _ = self.reply.send(Ok(existing.id.clone()));
                        Ok(())
                    }
                    BridgeMode::Cdp => target(existing, self.reply),
                };
            }
            let shared = TABS.with_borrow(|tabs| {
                tabs.values()
                    .find(|t| t.profile.id == id)
                    .map(|t| t.profile.clone())
            });
            if let Some(profile) = shared {
                if profile.mode != mode || profile.proxy != proxy {
                    return Err(E_FAIL.into());
                }
                return self.controller(profile);
            }
            let args = match mode {
                BridgeMode::NativeCom => String::new(),
                BridgeMode::Cdp => {
                    let mut args =
                        "--remote-debugging-port=0 --remote-debugging-address=127.0.0.1".to_owned();
                    if !proxy.is_empty() {
                        // Direct socket paths (including WebSocket) may skip WebResourceRequested.
                        // Only the proxy endpoint needs a local resolution. It pins public DNS itself.
                        let endpoint = proxy
                            .trim_start_matches("http://")
                            .replace("localhost", "127.0.0.1");
                        args += &format!(
                            r#" --host-resolver-rules="MAP {endpoint} {endpoint}, MAP * ~NOTFOUND""#
                        );
                        args += &format!(
                            " --proxy-server=http://{endpoint} --disable-quic --force-webrtc-ip-handling-policy=disable_non_proxied_udp"
                        );
                    }
                    args
                }
            };
            unsafe {
                let options = CoreWebView2EnvironmentOptions::default();
                options.set_additional_browser_arguments(args);
                options.set_allow_single_sign_on_using_os_primary_account(false);
                options.set_are_browser_extensions_enabled(false);
                options.set_enable_tracking_prevention(false);
                let options: ICoreWebView2EnvironmentOptions = options.into();
                CreateCoreWebView2EnvironmentWithOptions(
                    None,
                    &HSTRING::from(dir.as_os_str()),
                    &options,
                    &CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
                        move |status, env| {
                            status?;
                            self.controller(Rc::new(Profile {
                                id,
                                mode,
                                proxy,
                                env: env.ok_or(E_FAIL)?,
                            }))
                        },
                    )),
                )
            }
        }
    }
    fn owner(webview: &tauri::Webview) -> Result<WebviewWindow, String> {
        crate::browser_dock::owner_shell(webview.app_handle(), webview, "main")
    }
    #[tauri::command(rename_all = "snake_case")]
    #[allow(clippy::too_many_arguments)]
    pub async fn embedded_browser_ensure(
        webview: tauri::Webview,
        manager: tauri::State<'_, EmbeddedBrowserManager>,
        browser_id: String,
        profile_id: String,
        user_data_dir: PathBuf,
        proxy_url: Option<String>,
        initial_url: Option<String>,
        bounds: Value,
        bridge_mode: Option<String>,
    ) -> Result<Value, String> {
        ensure_tab(
            owner(&webview)?, &manager, browser_id, profile_id, user_data_dir,
            proxy_url, initial_url, bounds, bridge_mode,
        ).await
    }

    #[allow(clippy::too_many_arguments)]
    async fn ensure_tab(
        window: WebviewWindow,
        manager: &EmbeddedBrowserManager,
        browser_id: String,
        profile_id: String,
        user_data_dir: PathBuf,
        proxy_url: Option<String>,
        initial_url: Option<String>,
        bounds: Value,
        bridge_mode: Option<String>,
    ) -> Result<Value, String> {
        let valid = |s: &str| {
            !s.is_empty()
                && s.len() <= 100
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        };
        let mode = match bridge_mode.as_deref() {
            Some("native_com") => BridgeMode::NativeCom,
            Some("cdp") => BridgeMode::Cdp,
            None => {
                if proxy_url.as_deref().is_some_and(|s| !s.is_empty()) {
                    BridgeMode::Cdp
                } else {
                    BridgeMode::NativeCom
                }
            }
            Some(_) => return Err(err("Invalid bridge mode")),
        };
        let proxy_valid = match mode {
            BridgeMode::NativeCom => proxy_url.as_deref().is_none_or(|s| s.is_empty()),
            BridgeMode::Cdp => proxy_url.as_deref().is_some_and(loopback),
        };
        if !valid(&profile_id)
            || !valid(&browser_id)
            || user_data_dir != manager.root.join(&profile_id)
            || !proxy_valid
            || initial_url
                .as_deref()
                .is_some_and(|s| !public_url(s, false))
        {
            return Err(err("Invalid profile, proxy or address"));
        }
        let bounds = Bounds::parse(&bounds)?;
        let _guard = manager.creating.lock().await;
        let native_port = if mode == BridgeMode::NativeCom {
            Some(manager.ensure_bridge(&window)?)
        } else {
            None
        };
        let (reply, rx) = oneshot::channel();
        let create = Create {
            window: window.clone(),
            id: browser_id.clone(),
            bounds,
            url: initial_url,
            mode,
            reply,
        };
        let files = [
            user_data_dir.join("EBWebView").join("DevToolsActivePort"),
            user_data_dir.join("DevToolsActivePort"),
        ];
        let proxy_str = match mode {
            BridgeMode::NativeCom => String::new(),
            BridgeMode::Cdp => proxy_url.unwrap_or_default(),
        };
        window
            .run_on_main_thread(move || {
                let _ = create.start(profile_id, user_data_dir, proxy_str);
            })
            .map_err(err)?;
        let startup = async {
            let target_hint = rx.await.map_err(err)??;
            if let Some(port_num) = native_port {
                return Ok(json!({
                    "bridge_mode": "native_com",
                    "native_url": format!("http://127.0.0.1:{port_num}"),
                    "target_hint": target_hint,
                }));
            }
            loop {
                let active = files
                    .iter()
                    .find_map(|file| std::fs::read_to_string(file).ok());
                if let Some(n) = active.as_deref().and_then(port) {
                    return Ok(
                        json!({"target_hint":target_hint,"cdp_url":format!("http://127.0.0.1:{n}")}),
                    );
                }
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
        };
        let result = tokio::time::timeout(Duration::from_secs(15), startup)
            .await
            .unwrap_or_else(|_| {
                Err(err(if mode == BridgeMode::NativeCom {
                    "WebView2 startup timed out"
                } else {
                    "CDP startup timed out"
                }))
            });
        if result.is_err() {
            let _ = window.run_on_main_thread(move || remove(&browser_id));
        }
        result
    }
    fn remove(id: &str) {
        drop(take_dialog(id, false));
        drop(take_dialog(id, true));
        if let Some(t) = tab(id) {
            let active = std::mem::take(&mut t.diagnostics.borrow_mut().active);
            for op in active.into_values() {
                unsafe {
                    let _ = op.Cancel();
                }
            }
            let _ = std::fs::remove_dir_all(&t.download_dir);
            if let Some(parent) = t.download_dir.parent() {
                let _ = std::fs::remove_dir(parent);
            }
        }
        drop(TABS.with_borrow_mut(|tabs| tabs.remove(id)));
    }
    async fn apply(
        webview: tauri::Webview,
        id: String,
        action: impl FnOnce(&Tab) -> ComResult<()> + Send + 'static,
    ) -> Result<(), String> {
        let window = owner(&webview)?;
        let (tx, rx) = oneshot::channel();
        window
            .run_on_main_thread(move || {
                let result = tab(&id)
                    .ok_or_else(|| err("Closed"))
                    .and_then(|t| action(&t).map_err(err));
                let _ = tx.send(result);
            })
            .map_err(err)?;
        rx.await.map_err(err)?
    }
    #[tauri::command(rename_all = "snake_case")]
    pub async fn embedded_browser_set_bounds(
        webview: tauri::Webview,
        browser_id: String,
        bounds: Value,
        visible: bool,
        revision: Option<u64>,
    ) -> Result<(), String> {
        let bounds = Bounds::parse(&bounds)?;
        apply(webview, browser_id, move |tab| {
            if !tab.accept(revision) {
                return Ok(());
            }
            let was_visible = tab.visible.get();
            tab.bounds.set(bounds);
            tab.visible.set(visible);
            tab.layout()?;
            if visible && !was_visible {
                unsafe {
                    tab.state(&tab.main.0.CoreWebView2()?, false)?;
                }
                if let Some(view) = tab.popup.borrow().as_ref() {
                    unsafe { tab.state(&view.0.CoreWebView2()?, true)? }
                }
            }
            Ok(())
        })
        .await
    }
    #[tauri::command(rename_all = "snake_case")]
    pub async fn embedded_browser_set_visible(
        webview: tauri::Webview,
        browser_id: String,
        visible: bool,
        revision: Option<u64>,
    ) -> Result<(), String> {
        apply(webview, browser_id, move |tab| {
            if !tab.accept(revision) {
                return Ok(());
            }
            tab.visible.set(visible);
            tab.layout()
        })
        .await
    }
    #[tauri::command(rename_all = "snake_case")]
    pub async fn embedded_browser_navigate(
        webview: tauri::Webview,
        browser_id: String,
        url: String,
    ) -> Result<(), String> {
        if !public_url(&url, false) {
            return Err(err("Invalid address"));
        }
        apply(webview, browser_id, move |tab| unsafe {
            tab.main.0.CoreWebView2()?.Navigate(&HSTRING::from(url))
        })
        .await
    }
    macro_rules! nav {
        ($name:ident,$op:ident) => {
            #[tauri::command(rename_all = "snake_case")]
            pub async fn $name(webview: tauri::Webview, browser_id: String) -> Result<(), String> {
                apply(webview, browser_id, |tab| unsafe {
                    tab.main.0.CoreWebView2()?.$op()
                })
                .await
            }
        };
    }
    nav!(embedded_browser_go_back, GoBack);
    nav!(embedded_browser_go_forward, GoForward);
    nav!(embedded_browser_reload, Reload);
    nav!(embedded_browser_stop, Stop);
    #[tauri::command(rename_all = "snake_case")]
    pub async fn embedded_browser_close_popup(
        webview: tauri::Webview,
        browser_id: String,
    ) -> Result<(), String> {
        apply(webview, browser_id, Tab::close_popup).await
    }
    #[tauri::command(rename_all = "snake_case")]
    pub async fn embedded_browser_close(
        webview: tauri::Webview,
        browser_id: String,
    ) -> Result<(), String> {
        owner(&webview)?
            .run_on_main_thread(move || remove(&browser_id))
            .map_err(err)
    }

    // ---- Opt-in ICoreWebView2CookieManager commands (strictly user-triggered) ----

    #[derive(Default)]
    struct DomainCookieCounts {
        count: usize,
        http_only_count: usize,
        secure_count: usize,
        session_count: usize,
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn embedded_browser_list_cookies(
        webview: tauri::Webview,
        browser_id: String,
    ) -> Result<Value, String> {
        let window = owner(&webview)?;
        let (tx, rx) = oneshot::channel();
        window
            .run_on_main_thread(move || {
                let Some(t) = tab(&browser_id) else {
                    let _ = tx.send(Err(err("Closed")));
                    return;
                };
                let start = (|| -> ComResult<()> {
                    unsafe {
                        let core = t.main.0.CoreWebView2()?;
                        let mgr = core.cast::<ICoreWebView2_2>()?.CookieManager()?;
                        mgr.GetCookies(
                            w!(""),
                            &GetCookiesCompletedHandler::create(Box::new(move |status, list| {
                                let out = status.map_err(err).and_then(|_| {
                                    let Some(list) = list else {
                                        return Ok(json!({ "total_cookies": 0, "domains": [] }));
                                    };
                                    let mut count = 0u32;
                                    list.Count(&mut count).map_err(err)?;
                                    let mut by_domain: BTreeMap<String, DomainCookieCounts> =
                                        BTreeMap::new();
                                    let mut total = 0usize;
                                    for i in 0..count {
                                        let Ok(cookie) = list.GetValueAtIndex(i) else {
                                            continue;
                                        };
                                        let mut dom = PWSTR::null();
                                        if cookie.Domain(&mut dom).is_err() {
                                            continue;
                                        }
                                        let domain = normalize_cookie_domain(&take_pwstr(dom));
                                        if domain.is_empty() {
                                            continue;
                                        }
                                        let mut http_only = BOOL::default();
                                        let mut secure = BOOL::default();
                                        let mut session = BOOL::default();
                                        let _ = cookie.IsHttpOnly(&mut http_only);
                                        let _ = cookie.IsSecure(&mut secure);
                                        let _ = cookie.IsSession(&mut session);
                                        let entry = by_domain.entry(domain).or_default();
                                        entry.count += 1;
                                        if http_only.as_bool() {
                                            entry.http_only_count += 1;
                                        }
                                        if secure.as_bool() {
                                            entry.secure_count += 1;
                                        }
                                        if session.as_bool() {
                                            entry.session_count += 1;
                                        }
                                        total += 1;
                                    }
                                    let mut domains: Vec<Value> = by_domain
                                        .into_iter()
                                        .map(|(domain, c)| {
                                            json!({
                                                "domain": domain,
                                                "count": c.count,
                                                "http_only_count": c.http_only_count,
                                                "secure_count": c.secure_count,
                                                "session_count": c.session_count,
                                            })
                                        })
                                        .collect();
                                    domains.sort_by(|a, b| {
                                        let ca = a["count"].as_u64().unwrap_or(0);
                                        let cb = b["count"].as_u64().unwrap_or(0);
                                        cb.cmp(&ca).then_with(|| {
                                            a["domain"]
                                                .as_str()
                                                .unwrap_or("")
                                                .cmp(b["domain"].as_str().unwrap_or(""))
                                        })
                                    });
                                    Ok(json!({
                                        "total_cookies": total,
                                        "domains": domains,
                                    }))
                                });
                                let _ = tx.send(out);
                                Ok(())
                            })),
                        )
                    }
                })();
                if let Err(e) = start {
                    // Handler wasn't invoked; channel drops if moved.
                    let _ = e;
                }
            })
            .map_err(err)?;
        tokio::time::timeout(Duration::from_secs(10), rx)
            .await
            .map_err(|_| err("Listing cookies timed out"))?
            .map_err(err)?
    }

    struct ImportCookie {
        name: String,
        value: String,
        domain: String,
        path: String,
        expires: Option<f64>,
        http_only: Option<bool>,
        secure: Option<bool>,
        same_site: Option<COREWEBVIEW2_COOKIE_SAME_SITE_KIND>,
    }

    fn parse_same_site(raw: Option<&str>) -> Option<COREWEBVIEW2_COOKIE_SAME_SITE_KIND> {
        let lower = raw?.trim().to_ascii_lowercase();
        match lower.as_str() {
            "none" | "no_restriction" => Some(COREWEBVIEW2_COOKIE_SAME_SITE_KIND_NONE),
            "strict" => Some(COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT),
            "lax" | "unspecified" => Some(COREWEBVIEW2_COOKIE_SAME_SITE_KIND_LAX),
            _ => None,
        }
    }

    fn parse_import_cookie(item: &Value) -> Option<ImportCookie> {
        let name = item["name"].as_str()?.trim();
        if name.is_empty() || name.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return None;
        }
        let value = item["value"].as_str()?;
        let domain_raw = item["domain"].as_str()?.trim();
        let norm_domain = normalize_cookie_domain(domain_raw);
        if norm_domain.is_empty()
            || domain_raw
                .bytes()
                .any(|b| b <= 0x20 || b == 0x7f || b == b'/' || b == b':')
        {
            return None;
        }
        let domain = if domain_raw.starts_with('.') {
            format!(".{norm_domain}")
        } else {
            norm_domain
        };
        let path_raw = item["path"].as_str().unwrap_or("/").trim();
        let path = if path_raw.is_empty() || !path_raw.starts_with('/') {
            "/".to_owned()
        } else {
            path_raw.to_owned()
        };
        let expires = item["expires"]
            .as_f64()
            .filter(|n| n.is_finite() && *n > 0.0);
        let http_only = item["http_only"].as_bool();
        let secure = item["secure"].as_bool();
        let same_site = parse_same_site(item["same_site"].as_str());
        Some(ImportCookie {
            name: name.to_owned(),
            value: value.to_owned(),
            domain,
            path,
            expires,
            http_only,
            secure,
            same_site,
        })
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn embedded_browser_import_cookies(
        webview: tauri::Webview,
        browser_id: String,
        cookies: Value,
    ) -> Result<Value, String> {
        let list = cookies
            .as_array()
            .ok_or_else(|| err("Expected a JSON array of cookies"))?;
        if list.len() > MAX_IMPORT_COOKIES {
            return Err(err("Too many cookies in a single import"));
        }
        let mut parsed = Vec::with_capacity(list.len());
        let mut initial_skipped = 0usize;
        for item in list {
            if let Some(c) = parse_import_cookie(item) {
                parsed.push(c);
            } else {
                initial_skipped += 1;
            }
        }
        let window = owner(&webview)?;
        let (tx, rx) = oneshot::channel();
        window
            .run_on_main_thread(move || {
                let out = (|| -> Result<Value, String> {
                    let t = tab(&browser_id).ok_or_else(|| err("Closed"))?;
                    unsafe {
                        let core = t.main.0.CoreWebView2().map_err(err)?;
                        let mgr = core
                            .cast::<ICoreWebView2_2>()
                            .map_err(err)?
                            .CookieManager()
                            .map_err(err)?;
                        let mut imported = 0usize;
                        let mut skipped = initial_skipped;
                        let mut domains = BTreeSet::new();
                        for item in parsed {
                            let created = mgr.CreateCookie(
                                &HSTRING::from(&item.name),
                                &HSTRING::from(&item.value),
                                &HSTRING::from(&item.domain),
                                &HSTRING::from(&item.path),
                            );
                            let Ok(cookie) = created else {
                                skipped += 1;
                                continue;
                            };
                            if let Some(exp) = item.expires {
                                let _ = cookie.SetExpires(exp);
                            }
                            if let Some(ho) = item.http_only {
                                let _ = cookie.SetIsHttpOnly(ho);
                            }
                            let is_same_site_none =
                                item.same_site == Some(COREWEBVIEW2_COOKIE_SAME_SITE_KIND_NONE);
                            if let Some(sec) = item.secure {
                                let _ = cookie.SetIsSecure(sec || is_same_site_none);
                            } else if is_same_site_none {
                                let _ = cookie.SetIsSecure(true);
                            }
                            if let Some(ss) = item.same_site {
                                let _ = cookie.SetSameSite(ss);
                            }
                            if mgr.AddOrUpdateCookie(&cookie).is_ok() {
                                imported += 1;
                                domains.insert(normalize_cookie_domain(&item.domain));
                            } else {
                                skipped += 1;
                            }
                        }
                        Ok(json!({
                            "imported": imported,
                            "skipped": skipped,
                            "domains": domains.into_iter().collect::<Vec<_>>(),
                        }))
                    }
                })();
                let _ = tx.send(out);
            })
            .map_err(err)?;
        tokio::time::timeout(Duration::from_secs(15), rx)
            .await
            .map_err(|_| err("Importing cookies timed out"))?
            .map_err(err)?
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn embedded_browser_clear_cookies(
        webview: tauri::Webview,
        browser_id: String,
        domain: Option<String>,
    ) -> Result<Value, String> {
        let target_domain = domain
            .as_deref()
            .map(normalize_cookie_domain)
            .filter(|s| !s.is_empty());
        let window = owner(&webview)?;
        let (tx, rx) = oneshot::channel();
        window
            .run_on_main_thread(move || {
                let Some(t) = tab(&browser_id) else {
                    let _ = tx.send(Err(err("Closed")));
                    return;
                };
                let start = (|| -> ComResult<()> {
                    unsafe {
                        let core = t.main.0.CoreWebView2()?;
                        let mgr = core.cast::<ICoreWebView2_2>()?.CookieManager()?;
                        let mgr_cb = mgr.clone();
                        mgr.GetCookies(
                            w!(""),
                            &GetCookiesCompletedHandler::create(Box::new(move |status, list| {
                                let out = status.map_err(err).and_then(|_| {
                                    let Some(list) = list else {
                                        if target_domain.is_none() {
                                            mgr_cb.DeleteAllCookies().map_err(err)?;
                                        }
                                        return Ok(json!({ "deleted": 0 }));
                                    };
                                    let mut count = 0u32;
                                    list.Count(&mut count).map_err(err)?;
                                    if let Some(ref filter) = target_domain {
                                        let mut deleted = 0usize;
                                        for i in 0..count {
                                            let Ok(cookie) = list.GetValueAtIndex(i) else {
                                                continue;
                                            };
                                            let mut dom = PWSTR::null();
                                            if cookie.Domain(&mut dom).is_err() {
                                                continue;
                                            }
                                            let dom_str = take_pwstr(dom);
                                            if cookie_domain_matches(&dom_str, filter)
                                                && mgr_cb.DeleteCookie(&cookie).is_ok()
                                            {
                                                deleted += 1;
                                            }
                                        }
                                        Ok(json!({ "deleted": deleted }))
                                    } else {
                                        mgr_cb.DeleteAllCookies().map_err(err)?;
                                        Ok(json!({ "deleted": count }))
                                    }
                                });
                                let _ = tx.send(out);
                                Ok(())
                            })),
                        )
                    }
                })();
                if let Err(e) = start {
                    let _ = e;
                }
            })
            .map_err(err)?;
        tokio::time::timeout(Duration::from_secs(10), rx)
            .await
            .map_err(|_| err("Clearing cookies timed out"))?
            .map_err(err)?
    }

    pub fn watch_main(window: &WebviewWindow) {
        // Agent browser_open may precede the first UI-created tab.
        if let Err(error) = window.state::<EmbeddedBrowserManager>().ensure_bridge(window) {
            eprintln!("Native browser bridge unavailable: {error}");
        }
        let cleanup_window = window.clone();
        window.on_window_event(move |event| match event {
            WindowEvent::Moved(_) | WindowEvent::ScaleFactorChanged { .. } => {
                let tabs = TABS.with_borrow(|tabs| tabs.values().cloned().collect::<Vec<_>>());
                for t in tabs {
                    unsafe {
                        let _ = t.main.0.NotifyParentWindowPositionChanged();
                        if let Some(view) = t.popup.borrow().as_ref() {
                            let _ = view.0.NotifyParentWindowPositionChanged();
                        }
                    }
                    if matches!(event, WindowEvent::ScaleFactorChanged { .. }) {
                        let _ = t.layout();
                    }
                }
            }
            WindowEvent::Destroyed => {
                for id in TABS.with_borrow(|tabs| tabs.keys().cloned().collect::<Vec<_>>()) {
                    remove(&id);
                }
                if let Some(manager) = cleanup_window.try_state::<EmbeddedBrowserManager>() {
                    manager.shutdown_bridge();
                }
            }
            _ => (),
        });
    }
    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn dialog_payload_validation() {
            assert_eq!(
                parse_dialog_payload(&json!({"accept":true,"prompt_text":"ok"})).unwrap(),
                (true, Some("ok".into()))
            );
            assert_eq!(
                parse_dialog_payload(&json!({"accept":false})).unwrap(),
                (false, None)
            );
            assert!(parse_dialog_payload(&json!({"accept":1})).is_err());
            assert!(parse_dialog_payload(&json!({"accept":true,"prompt_text":false})).is_err());
        }

        #[test]
        fn emulate_payload_validation() {
            let (metrics,media)=parse_emulate_payload(&json!({"width":1,"height":9000,"device_scale_factor":8,"is_mobile":true,"color_scheme":"dark"})).unwrap();
            assert_eq!(
                metrics.unwrap(),
                json!({"width":240,"height":3840,"deviceScaleFactor":4.0,"mobile":true})
            );
            assert_eq!(media.unwrap()["features"][0]["value"], "dark");
            assert_eq!(
                parse_emulate_payload(&json!({"color_scheme":null})).unwrap(),
                (None, Some(json!({"features":[]})))
            );
            assert!(parse_emulate_payload(&json!({"width":"x"})).is_err());
            assert!(parse_emulate_payload(&json!({"color_scheme":"blue"})).is_err());
        }

        #[test]
        fn modal_wakes_only_matching_requests() {
            let (tx, mut rx) = oneshot::channel();
            let slot = Rc::new(RefCell::new(Some(tx)));
            let mut waiters = vec![(true, Rc::downgrade(&slot))];
            let info = json!({"type":"prompt"});
            wake_dialog_waiters(&mut waiters, false, &info);
            assert!(rx.try_recv().is_err());
            wake_dialog_waiters(&mut waiters, true, &info);
            assert_eq!(rx.try_recv().unwrap().unwrap()["pending_dialog"], info);
            assert!(waiters.is_empty());
            assert!(slot.borrow().is_none());
        }

        #[test]
        fn synthetic_focus_window() {
            assert!(!agent_input_active(None));
            assert!(agent_input_active(Some(
                std::time::Instant::now() + Duration::from_millis(200)
            )));
            assert!(!agent_input_active(Some(std::time::Instant::now())));
        }

        #[test]
        fn diagnostics_ring_and_paths() {
            let mut d = Diagnostics::default();
            for _ in 0..110 {
                d.push(json!({}), false);
                d.push(json!({}), true);
            }
            assert_eq!(d.downloads.len(), 50);
            assert_eq!(d.failed_requests.len(), 100);
            assert_eq!(d.snapshot(219)["downloads"][0]["seq"], 220);
            assert_eq!(safe_download_name("../folder/file?.txt"), "file_.txt");
        }

        #[test]
        fn upload_payload_validation() {
            let dir = std::env::temp_dir().join(format!(
                "crossnode-upload-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir(&dir).unwrap();
            let file = dir.join("example.txt");
            std::fs::write(&file, b"x").unwrap();
            let mut body = json!({"target_script":"document.body","click_x":-1,"click_y":999999});
            for mode in ["input", "file_chooser", "drop", "paste", "unknown"] {
                body["mode"] = json!(mode);
                body["files"] = json!([]);
                assert_eq!(parse_upload_payload(&body).is_ok(), mode == "input");
                body["files"] = json!([std::fs::canonicalize(&file).unwrap()]);
                let parsed = parse_upload_payload(&body);
                assert_eq!(parsed.is_ok(), mode != "unknown");
                if let Ok(p) = parsed {
                    assert_eq!(p.files[0], file.to_string_lossy());
                    if mode == "file_chooser" {
                        assert_eq!((p.x, p.y), (0., MAX_INPUT_COORD));
                    }
                }
            }
            body["mode"] = json!("file_chooser");
            body["click_x"] = json!("bad");
            assert!(parse_upload_payload(&body).is_err());
            body["mode"] = json!("drop");
            body["files"] = json!(vec![&file; 21]);
            assert!(parse_upload_payload(&body).is_err());
            for name in [
                ".env",
                ".env.local",
                ".npmrc",
                ".netrc",
                "id_rsa",
                "id_ed25519",
                "id_ecdsa",
                "id_dsa",
                "a.pem",
                "a.KEY",
                "a.p12",
                "a.pfx",
            ] {
                let secret = dir.join(name);
                std::fs::write(&secret, b"").unwrap();
                body["files"] = json!([secret]);
                assert!(parse_upload_payload(&body).is_err());
            }
            let link = dir.join("link");
            if std::os::windows::fs::symlink_file(&file, &link).is_ok() {
                body["files"] = json!([link]);
                assert!(parse_upload_payload(&body).is_err());
            }
            for bad in [dir.clone(), dir.join("missing"), PathBuf::from("relative")] {
                body["files"] = json!([bad]);
                assert!(parse_upload_payload(&body).is_err());
            }
            body["files"] = json!([file]);
            for script in [" ".to_owned(), "a".repeat(32769)] {
                body["target_script"] = json!(script);
                assert!(parse_upload_payload(&body).is_err());
            }
            std::fs::remove_dir_all(dir).unwrap();
        }
        #[test]
        fn physical_edges_and_popup() {
            let b = Bounds::parse(&json!({"x":2.5,"y":7,"width":301,"height":180})).unwrap();
            assert_eq!(
                b.rect(1.5, false),
                RECT {
                    left: 4,
                    top: 11,
                    right: 455,
                    bottom: 281
                }
            );
            assert_eq!(b.rect(1.5, true).top, 53);
        }
        #[test]
        fn devtools_active_port() {
            assert_eq!(port("39201\r\n/devtools/browser/test"), Some(39201));
            for bad in ["", "65536", "0", "-1", "42x"] {
                assert_eq!(port(bad), None)
            }
        }
        #[test]
        fn loopback_only() {
            assert!(loopback("http://127.0.0.1:8000"));
            assert!(loopback("http://localhost:9000"));
            for bad in [
                "http://localhost:80/x",
                "http://example.org:80",
                "http://localhost:80 --flag",
                "http://localhost:80@example.org",
            ] {
                assert!(!loopback(bad))
            }
        }
        #[test]
        fn popup_urls() {
            assert!(public_url("https://example.org/login", false));
            assert!(public_url("http://example.org", false));
            for bad in [
                "file:///",
                "javascript:void(0)",
                "data:,",
                "https://127.1",
                "https://[::1]",
                "https://x.localhost",
                "https://[::ffff:7f00:1]",
                "https://[fe80::1]",
            ] {
                assert!(!public_url(bad, false))
            }
        }
        #[test]
        fn native_com_bearer_token_auth() {
            let token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
            let good = format!("Bearer {token}");
            assert!(verify_bearer_auth(Some(&good), token));
            assert!(!verify_bearer_auth(None, token));
            assert!(!verify_bearer_auth(Some(""), token));
            assert!(!verify_bearer_auth(Some(token), token));
            assert!(!verify_bearer_auth(Some(&format!("Basic {token}")), token));
            assert!(!verify_bearer_auth(
                Some(&format!("Bearer {}0", &token[..token.len() - 1])),
                token
            ));
            assert!(!verify_bearer_auth(
                Some(&format!("Bearer {token}extra")),
                token
            ));
            assert!(!verify_bearer_auth(Some("Bearer "), ""));
        }
        #[test]
        fn restricted_chromium_ports_filtered() {
            for blocked in [0, 22, 25, 135, 2049, 5060, 6000, 6030, 6063, 6665, 6669, 10080] {
                assert!(
                    is_restricted_port(blocked),
                    "expected port {blocked} to be restricted"
                );
            }
            for allowed in [80, 443, 3000, 8080, 12345, 49152, 59999] {
                assert!(
                    !is_restricted_port(allowed),
                    "expected port {allowed} to be allowed"
                );
            }
            let (listener, bound) = bind_unrestricted_loopback().unwrap();
            assert!(!is_restricted_port(bound));
            drop(listener);
        }
        #[test]
        fn cookie_domain_matching_semantics() {
            assert!(cookie_domain_matches(".chatgpt.com", "chatgpt.com"));
            assert!(cookie_domain_matches("chatgpt.com", ".ChatGPT.COM"));
            assert!(cookie_domain_matches("auth.chatgpt.com", "chatgpt.com"));
            assert!(cookie_domain_matches(".sub.chatgpt.com", ".chatgpt.com"));
            assert!(!cookie_domain_matches("evilchatgpt.com", "chatgpt.com"));
            assert!(!cookie_domain_matches("chatgpt.com.evil.org", "chatgpt.com"));
            assert!(!cookie_domain_matches("", "chatgpt.com"));
            assert!(!cookie_domain_matches("chatgpt.com", ""));
        }
        #[test]
        fn base64_encoder_matches_rfc4648() {
            assert_eq!(encode_base64(b""), "");
            assert_eq!(encode_base64(b"f"), "Zg==");
            assert_eq!(encode_base64(b"fo"), "Zm8=");
            assert_eq!(encode_base64(b"foo"), "Zm9v");
            assert_eq!(encode_base64(b"foob"), "Zm9vYg==");
            assert_eq!(encode_base64(b"fooba"), "Zm9vYmE=");
            assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
            assert_eq!(encode_base64(&[0x89, 0x50, 0x4e, 0x47]), "iVBORw==");
        }
        #[test]
        fn input_payload_click_dblclick_rightclick_serialization_and_clamping() {
            // Single click with negative and oversized coordinate clamping + click_count clamping
            let steps = parse_input_payload(&json!({
                "kind": "click",
                "x": -12.5,
                "y": 250_000.0,
                "click_count": 9,
                "modifiers": 0xff
            }))
            .unwrap();
            // mouseMoved + 3 * (mousePressed + mouseReleased) = 7 steps
            assert_eq!(steps.len(), 7);
            assert!(steps.iter().all(|s| s.method == AllowedInputMethod::DispatchMouseEvent));
            assert_eq!(steps[0].method.as_str(), "Input.dispatchMouseEvent");
            assert_eq!(steps[0].params["type"], "mouseMoved");
            assert_eq!(steps[0].params["x"], 0.0);
            assert_eq!(steps[0].params["y"], MAX_INPUT_COORD);
            assert_eq!(steps[0].params["modifiers"], 0x0f);
            assert_eq!(steps[1].params["type"], "mousePressed");
            assert_eq!(steps[1].params["button"], "left");
            assert_eq!(steps[1].params["buttons"], 1);
            assert_eq!(steps[1].params["clickCount"], 1);
            assert_eq!(steps[5].params["clickCount"], 3);
            assert_eq!(steps[6].params["type"], "mouseReleased");
            assert_eq!(steps[6].params["buttons"], 0);
            assert_eq!(steps[6].params["clickCount"], 3);

            // dblclick defaults click_count to 2
            let dbl = parse_input_payload(&json!({ "kind": "dblclick", "x": 40, "y": 50 })).unwrap();
            assert_eq!(dbl.len(), 5);
            assert_eq!(dbl[3].params["clickCount"], 2);
            assert_eq!(dbl[4].params["clickCount"], 2);

            // rightclick defaults button to right (buttons=2)
            let right = parse_input_payload(&json!({ "kind": "rightclick", "x": 15, "y": 25 })).unwrap();
            assert_eq!(right.len(), 3);
            assert_eq!(right[1].params["button"], "right");
            assert_eq!(right[1].params["buttons"], 2);
            assert_eq!(right[2].params["button"], "right");
            assert_eq!(right[2].params["buttons"], 0);
        }
        #[test]
        fn input_payload_hover_drag_wheel_serialization_and_step_clamping() {
            let hover = parse_input_payload(&json!({ "kind": "hover", "x": 120.5, "y": 88.25, "modifiers": 8 })).unwrap();
            assert_eq!(hover.len(), 1);
            assert_eq!(hover[0].method, AllowedInputMethod::DispatchMouseEvent);
            assert_eq!(hover[0].params["type"], "mouseMoved");
            assert_eq!(hover[0].params["x"], 120.5);
            assert_eq!(hover[0].params["y"], 88.25);
            assert_eq!(hover[0].params["modifiers"], 8);

            // drag steps clamped 2..=24 (1 -> 2, 100 -> 24)
            let drag_min = parse_input_payload(&json!({
                "kind": "drag",
                "from_x": 10,
                "from_y": 20,
                "to_x": 110,
                "to_y": 220,
                "steps": 1
            }))
            .unwrap();
            // mouseMoved + mousePressed + 2*mouseMoved + mouseReleased = 5
            assert_eq!(drag_min.len(), 5);
            assert_eq!(drag_min[1].params["type"], "mousePressed");
            assert_eq!(drag_min[1].params["buttons"], 1);
            assert_eq!(drag_min[2].params["type"], "mouseMoved");
            assert_eq!(drag_min[2].params["buttons"], 1);
            assert_eq!(drag_min[2].params["x"], 60.0);
            assert_eq!(drag_min[2].params["y"], 120.0);
            assert_eq!(drag_min[3].params["x"], 110.0);
            assert_eq!(drag_min[3].params["y"], 220.0);
            assert_eq!(drag_min[4].params["type"], "mouseReleased");
            assert_eq!(drag_min[4].params["buttons"], 0);

            let drag_max = parse_input_payload(&json!({
                "kind": "drag",
                "from_x": 0,
                "from_y": 0,
                "to_x": 240,
                "to_y": 0,
                "steps": 99
            }))
            .unwrap();
            // mouseMoved + mousePressed + 24*mouseMoved + mouseReleased = 27
            assert_eq!(drag_max.len(), 27);

            // wheel allows negative deltas and clamps extreme deltas
            let wheel = parse_input_payload(&json!({
                "kind": "wheel",
                "x": 300,
                "y": 400,
                "delta_x": -250_000.0,
                "delta_y": 320.0
            }))
            .unwrap();
            assert_eq!(wheel.len(), 1);
            assert_eq!(wheel[0].params["type"], "mouseWheel");
            assert_eq!(wheel[0].params["deltaX"], -MAX_WHEEL_DELTA);
            assert_eq!(wheel[0].params["deltaY"], 320.0);
        }
        #[test]
        fn input_payload_key_insert_text_and_compound_actions() {
            // Compound fill sequence: click + Ctrl+a + Backspace + insert_text
            let steps = parse_input_payload(&json!({
                "actions": [
                    { "kind": "click", "x": 100, "y": 200 },
                    { "kind": "key", "key": "a", "code": "KeyA", "windows_virtual_key_code": 65, "modifiers": 2 },
                    { "kind": "key", "key": "Backspace", "code": "Backspace", "windows_virtual_key_code": 8 },
                    { "kind": "insert_text", "text": "蓝猫测试 Flow 0.4.5-k" },
                    { "kind": "key", "key": "Enter", "code": "Enter", "text": "\r", "windows_virtual_key_code": 13 }
                ]
            }))
            .unwrap();
            // click(3) + key(2) + key(2) + insert_text(1) + key(2) = 10
            assert_eq!(steps.len(), 10);
            // Ctrl+a uses rawKeyDown (no text)
            assert_eq!(steps[3].method, AllowedInputMethod::DispatchKeyEvent);
            assert_eq!(steps[3].params["type"], "rawKeyDown");
            assert_eq!(steps[3].params["modifiers"], 2);
            assert_eq!(steps[3].params["windowsVirtualKeyCode"], 65);
            assert!(steps[3].params.get("text").is_none());
            assert_eq!(steps[4].params["type"], "keyUp");
            // insert_text
            assert_eq!(steps[7].method, AllowedInputMethod::InsertText);
            assert_eq!(steps[7].method.as_str(), "Input.insertText");
            assert_eq!(steps[7].params["text"], "蓝猫测试 Flow 0.4.5-k");
            // Enter with text uses keyDown + text/unmodifiedText
            assert_eq!(steps[8].method, AllowedInputMethod::DispatchKeyEvent);
            assert_eq!(steps[8].params["type"], "keyDown");
            assert_eq!(steps[8].params["text"], "\r");
            assert_eq!(steps[8].params["unmodifiedText"], "\r");
            assert_eq!(steps[8].params["windowsVirtualKeyCode"], 13);
            assert_eq!(steps[9].params["type"], "keyUp");
        }
        #[test]
        fn input_payload_validation_rejects_bad_requests() {
            assert_eq!(parse_input_payload(&json!({})).unwrap_err().0, 400);
            assert_eq!(parse_input_payload(&json!({ "actions": [] })).unwrap_err().0, 400);
            let too_many: Vec<Value> = (0..33)
                .map(|_| json!({ "kind": "hover", "x": 1, "y": 1 }))
                .collect();
            assert_eq!(parse_input_payload(&json!({ "actions": too_many })).unwrap_err().0, 400);
            assert_eq!(
                parse_input_payload(&json!({ "kind": "Runtime.enable" })).unwrap_err().0,
                400
            );
            assert_eq!(
                parse_input_payload(&json!({ "kind": "click", "x": "bad", "y": 10 })).unwrap_err().0,
                400
            );
            assert_eq!(
                parse_input_payload(&json!({ "kind": "click", "x": 10, "y": 10, "button": "side" }))
                    .unwrap_err()
                    .0,
                400
            );
            assert_eq!(
                parse_input_payload(&json!({ "kind": "insert_text", "text": "x".repeat(MAX_INSERT_TEXT_CHARS + 1) }))
                    .unwrap_err()
                    .0,
                400
            );
            assert_eq!(
                parse_input_payload(&json!({ "kind": "key", "key": "" })).unwrap_err().0,
                400
            );
            assert_eq!(
                parse_input_payload(&json!({ "kind": "key", "key": "a", "windows_virtual_key_code": -1 }))
                    .unwrap_err()
                    .0,
                400
            );
        }
    }
}
