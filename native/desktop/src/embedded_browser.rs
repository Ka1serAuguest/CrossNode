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
    use std::result::Result;
    use std::{
        cell::{Cell, RefCell},
        collections::HashMap,
        path::PathBuf,
        rc::{Rc, Weak},
        time::Duration,
    };
    use tauri::{Emitter, WebviewWindow, WindowEvent};
    use tokio::sync::{Mutex, oneshot};
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
    use windows::{
        Win32::{
            Foundation::{E_FAIL, HWND, RECT},
            UI::WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, HWND_TOP, SW_HIDE, SW_SHOWNA,
                SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE,
                SetWindowPos, ShowWindow, WINDOW_EX_STYLE, WS_CHILD, WS_CLIPCHILDREN,
                WS_CLIPSIBLINGS,
            },
        },
        core::{BOOL, HSTRING, Interface, PCWSTR, PWSTR, Result as ComResult, w},
    };

    pub struct EmbeddedBrowserManager {
        root: PathBuf,
        creating: Mutex<()>,
    }
    impl EmbeddedBrowserManager {
        pub fn new(root: PathBuf) -> Self {
            Self {
                root,
                creating: Mutex::new(()),
            }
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
        fn set_layout(&self, rect: RECT, visible: bool) -> ComResult<()> {
            let width = (rect.right - rect.left).max(0);
            let height = (rect.bottom - rect.top).max(0);
            unsafe {
                if visible && width > 0 && height > 0 {
                    let _ = SetWindowPos(
                        self.1,
                        Some(HWND_TOP),
                        rect.left,
                        rect.top,
                        width,
                        height,
                        SWP_ASYNCWINDOWPOS | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                    );
                    let _ = ShowWindow(self.1, SW_SHOWNA);
                    self.0.SetBounds(RECT {
                        left: 0,
                        top: 0,
                        right: width,
                        bottom: height,
                    })?;
                    self.0.SetIsVisible(true)?;
                } else {
                    self.0.SetIsVisible(false)?;
                    let _ = ShowWindow(self.1, SW_HIDE);
                }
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
        proxy: String,
        env: ICoreWebView2Environment,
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
    }
    impl Tab {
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
                .set_layout(bounds.rect(scale, false), show && !has_popup)?;
            if let Some(view) = self.popup.borrow().as_ref() {
                view.set_layout(bounds.rect(scale, true), show && bounds.height > 28.)?;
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
            let old = self.popup.take();
            drop(old);
            self.popup_state("");
            self.layout()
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
                        view.0.SetIsVisible(false)?;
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
                            TABS.with_borrow_mut(|tabs| tabs.remove(&tab.id));
                        }
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            let weak = Rc::downgrade(tab);
            view.0.add_GotFocus(
                &FocusChangedEventHandler::create(Box::new(move |_, _| {
                    if let Some(tab) = weak.upgrade() {
                        tab.emit("focus", json!({}));
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            let weak = Rc::downgrade(tab);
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
        reply: Reply,
    }
    impl Create {
        fn controller(self, profile: Rc<Profile>) -> ComResult<()> {
            let parent = self.window.hwnd().map_err(|_| E_FAIL)?;
            let host = OwnedHwnd::create(parent)?;
            let host_handle = host.handle();
            unsafe {
                profile.env.clone().CreateCoreWebView2Controller(
                    host_handle,
                    &CreateCoreWebView2ControllerCompletedHandler::create(Box::new(
                        move |status, controller| {
                            status?;
                            let main = View(controller.ok_or(E_FAIL)?, host.take());
                            main.0.SetIsVisible(false)?;
                            if self.reply.is_closed() || self.window.hwnd().is_err() {
                                return Ok(());
                            }
                            let tab = Rc::new(Tab {
                                window: self.window,
                                id: self.id,
                                profile,
                                main,
                                popup: RefCell::default(),
                                bounds: Cell::new(self.bounds),
                                visible: Cell::new(false),
                                loading: Cell::new(false),
                                revision: Cell::new(0),
                            });
                            install(&tab, &tab.main, false)?;
                            tab.layout()?;
                            if let Some(url) = self.url {
                                tab.main.0.CoreWebView2()?.Navigate(&HSTRING::from(url))?;
                            }
                            TABS.with_borrow_mut(|tabs| tabs.insert(tab.id.clone(), tab.clone()));
                            target(tab, self.reply)
                        },
                    )),
                )
            }
        }
        fn start(self, id: String, dir: PathBuf, proxy: String) -> ComResult<()> {
            if let Some(existing) = tab(&self.id) {
                if existing.profile.id != id || existing.profile.proxy != proxy {
                    return Err(E_FAIL.into());
                }
                return target(existing, self.reply);
            }
            let shared = TABS.with_borrow(|tabs| {
                tabs.values()
                    .find(|t| t.profile.id == id)
                    .map(|t| t.profile.clone())
            });
            if let Some(profile) = shared {
                if profile.proxy != proxy {
                    return Err(E_FAIL.into());
                }
                return self.controller(profile);
            }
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
            unsafe {
                let options = CoreWebView2EnvironmentOptions::default();
                options.set_additional_browser_arguments(args);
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
        use tauri::Manager;
        crate::browser_dock::owner_shell(webview.app_handle(), webview, "main")
    }
    #[tauri::command(rename_all = "snake_case")]
    pub async fn embedded_browser_ensure(
        webview: tauri::Webview,
        manager: tauri::State<'_, EmbeddedBrowserManager>,
        browser_id: String,
        profile_id: String,
        user_data_dir: PathBuf,
        proxy_url: Option<String>,
        initial_url: Option<String>,
        bounds: Value,
    ) -> Result<Value, String> {
        let window = owner(&webview)?;
        let valid = |s: &str| {
            !s.is_empty()
                && s.len() <= 100
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        };
        if !valid(&profile_id)
            || !valid(&browser_id)
            || user_data_dir != manager.root.join(&profile_id)
            || proxy_url.as_deref().is_none_or(|s| !loopback(s))
            || initial_url
                .as_deref()
                .is_some_and(|s| !public_url(s, false))
        {
            return Err(err("Invalid profile, proxy or address"));
        }
        let bounds = Bounds::parse(&bounds)?;
        let _guard = manager.creating.lock().await;
        let (reply, rx) = oneshot::channel();
        let create = Create {
            window: window.clone(),
            id: browser_id.clone(),
            bounds,
            url: initial_url,
            reply,
        };
        let files = [
            user_data_dir.join("EBWebView").join("DevToolsActivePort"),
            user_data_dir.join("DevToolsActivePort"),
        ];
        window
            .run_on_main_thread(move || {
                let _ = create.start(profile_id, user_data_dir, proxy_url.unwrap_or_default());
            })
            .map_err(err)?;
        let startup = async {
            let target_hint = rx.await.map_err(err)??;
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
            .unwrap_or_else(|_| Err(err("CDP startup timed out")));
        if result.is_err() {
            let _ = window.run_on_main_thread(move || remove(&browser_id));
        }
        result
    }
    fn remove(id: &str) {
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
    pub fn watch_main(window: &WebviewWindow) {
        window.on_window_event(|event| match event {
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
            WindowEvent::Destroyed => drop(TABS.with_borrow_mut(std::mem::take)),
            _ => (),
        });
    }
    #[cfg(test)]
    mod tests {
        use super::*;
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
    }
}
