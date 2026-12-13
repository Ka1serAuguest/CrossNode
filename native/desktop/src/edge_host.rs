use serde_json::Value;
use std::collections::{HashMap, HashSet};

// Win32 style constants (standard fixed values; defined platform-independently so
// style-mask logic and unit tests compile and run identically on all targets).
pub const STYLE_WS_POPUP: u32 = 0x8000_0000;
pub const STYLE_WS_CHILD: u32 = 0x4000_0000;
pub const STYLE_WS_CLIPSIBLINGS: u32 = 0x0400_0000;
pub const STYLE_WS_CLIPCHILDREN: u32 = 0x0200_0000;
pub const STYLE_WS_CAPTION: u32 = 0x00C0_0000;
pub const STYLE_WS_SYSMENU: u32 = 0x0008_0000;
pub const STYLE_WS_THICKFRAME: u32 = 0x0004_0000;
pub const STYLE_WS_MINIMIZEBOX: u32 = 0x0002_0000;
pub const STYLE_WS_MAXIMIZEBOX: u32 = 0x0001_0000;

pub const EX_STYLE_WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
pub const EX_STYLE_WS_EX_APPWINDOW: u32 = 0x0004_0000;

pub const STRIP_STYLE_MASK: u32 = STYLE_WS_POPUP
    | STYLE_WS_CAPTION
    | STYLE_WS_THICKFRAME
    | STYLE_WS_MINIMIZEBOX
    | STYLE_WS_MAXIMIZEBOX
    | STYLE_WS_SYSMENU;
pub const ADD_STYLE_MASK: u32 = STYLE_WS_CHILD | STYLE_WS_CLIPCHILDREN | STYLE_WS_CLIPSIBLINGS;

pub fn compute_embedded_styles(orig_style: isize, orig_ex_style: isize) -> (isize, isize) {
    let style = ((orig_style as u32) & !STRIP_STYLE_MASK) | ADD_STYLE_MASK;
    let ex_style = ((orig_ex_style as u32) & !EX_STYLE_WS_EX_APPWINDOW) | EX_STYLE_WS_EX_TOOLWINDOW;
    ((style as usize) as isize, (ex_style as usize) as isize)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PhysicalRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Bounds {
    pub fn parse(v: &Value) -> Result<Self, String> {
        let number = |key: &str| {
            v[key]
                .as_f64()
                .filter(|n| n.is_finite() && n.abs() < 100_000.0)
                .ok_or_else(|| format!("EdgeHost: invalid bounds.{key}"))
        };
        let b = Self {
            x: number("x")?,
            y: number("y")?,
            width: number("width")?,
            height: number("height")?,
        };
        if b.width < 0.0 || b.height < 0.0 {
            return Err("EdgeHost: negative bounds size".into());
        }
        Ok(b)
    }

    pub fn physical_rect(self, scale: f64) -> PhysicalRect {
        let s = if scale.is_finite() && scale > 0.0 {
            scale
        } else {
            1.0
        };
        let px = (self.x * s).round() as i32;
        let py = (self.y * s).round() as i32;
        let right = ((self.x + self.width) * s).round() as i32;
        let bottom = ((self.y + self.height) * s).round() as i32;
        PhysicalRect {
            x: px,
            y: py,
            width: (right - px).max(0),
            height: (bottom - py).max(0),
        }
    }
}

pub fn valid_browser_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Pure state table mapping CrossNode `browser_id` tabs to shared `edge_pid` hosted entries.
/// Keeping ownership, revision fencing, and peer sharing generic makes every state transition
/// deterministically unit-testable without live Win32 HWNDs.
#[derive(Debug)]
pub struct HostedEntry<H> {
    pub handle: H,
    pub owner_browser_id: String,
    pub members: HashSet<String>,
    pub bounds: Bounds,
    pub visible: bool,
    pub revision: u64,
}

impl<H> HostedEntry<H> {
    fn accept_revision(&mut self, revision: Option<u64>) -> bool {
        if let Some(next) = revision {
            if next <= self.revision {
                return false;
            }
            self.revision = next;
        }
        true
    }
}

#[derive(Debug)]
pub struct EdgeHostTable<H> {
    by_browser: HashMap<String, u32>,
    by_pid: HashMap<u32, HostedEntry<H>>,
}

impl<H> Default for EdgeHostTable<H> {
    fn default() -> Self {
        Self {
            by_browser: HashMap::new(),
            by_pid: HashMap::new(),
        }
    }
}

impl<H> EdgeHostTable<H> {
    pub fn get_by_pid(&self, edge_pid: u32) -> Option<&HostedEntry<H>> {
        self.by_pid.get(&edge_pid)
    }

    pub fn get_by_browser(&self, browser_id: &str) -> Option<&HostedEntry<H>> {
        let pid = *self.by_browser.get(browser_id)?;
        self.by_pid.get(&pid)
    }

    pub fn values(&self) -> impl Iterator<Item = &HostedEntry<H>> {
        self.by_pid.values()
    }

    /// Attaches `browser_id` to an existing live `edge_pid` entry if present, updating ownership
    /// and layout. Returns `Some(&HostedEntry<H>)` if shared, or `None` if `edge_pid` is not
    /// currently hosted.
    pub fn attach_existing(
        &mut self,
        browser_id: &str,
        edge_pid: u32,
        bounds: Bounds,
        visible: bool,
        revision: Option<u64>,
    ) -> Option<&HostedEntry<H>> {
        if !self.by_pid.contains_key(&edge_pid) {
            return None;
        }
        // If this browser_id was somehow bound to a different old pid, unlink it cleanly.
        if let Some(old_pid) = self.by_browser.insert(browser_id.to_string(), edge_pid)
            && old_pid != edge_pid
            && let Some(old_entry) = self.by_pid.get_mut(&old_pid)
        {
            old_entry.members.remove(browser_id);
        }
        let entry = self.by_pid.get_mut(&edge_pid)?;
        entry.members.insert(browser_id.to_string());
        entry.owner_browser_id = browser_id.to_string();
        if let Some(rev) = revision
            && rev > entry.revision
        {
            entry.revision = rev;
        }
        entry.bounds = bounds;
        entry.visible = visible;
        Some(entry)
    }

    /// Inserts a newly-attached `edge_pid` host entry and binds `browser_id` as its initial owner.
    pub fn insert_new(
        &mut self,
        browser_id: &str,
        edge_pid: u32,
        handle: H,
        bounds: Bounds,
        visible: bool,
        revision: Option<u64>,
    ) -> &HostedEntry<H> {
        let mut members = HashSet::new();
        members.insert(browser_id.to_string());
        self.by_browser.insert(browser_id.to_string(), edge_pid);
        self.by_pid.insert(
            edge_pid,
            HostedEntry {
                handle,
                owner_browser_id: browser_id.to_string(),
                members,
                bounds,
                visible,
                revision: revision.unwrap_or(0),
            },
        );
        self.by_pid.get(&edge_pid).expect("just inserted")
    }

    /// Updates bounds & visibility for `browser_id`.
    /// Returns `Ok(Some(&HostedEntry))` when layout should be applied, `Ok(None)` when ignored
    /// (stale revision or non-owner hide while another tab actively owns the shared Edge HWND),
    /// or `Err(())` if `browser_id` is not hosted.
    pub fn update_bounds(
        &mut self,
        browser_id: &str,
        bounds: Bounds,
        visible: bool,
        revision: Option<u64>,
    ) -> Result<Option<&HostedEntry<H>>, ()> {
        let pid = *self.by_browser.get(browser_id).ok_or(())?;
        let entry = self.by_pid.get_mut(&pid).ok_or(())?;
        if !visible && entry.owner_browser_id != browser_id {
            return Ok(None);
        }
        if !entry.accept_revision(revision) {
            return Ok(None);
        }
        if visible {
            entry.owner_browser_id = browser_id.to_string();
        }
        entry.bounds = bounds;
        entry.visible = visible;
        Ok(Some(entry))
    }

    /// Updates visibility for `browser_id` with identical owner & revision guards.
    pub fn update_visible(
        &mut self,
        browser_id: &str,
        visible: bool,
        revision: Option<u64>,
    ) -> Result<Option<&HostedEntry<H>>, ()> {
        let pid = *self.by_browser.get(browser_id).ok_or(())?;
        let entry = self.by_pid.get_mut(&pid).ok_or(())?;
        if !visible && entry.owner_browser_id != browser_id {
            return Ok(None);
        }
        if !entry.accept_revision(revision) {
            return Ok(None);
        }
        if visible {
            entry.owner_browser_id = browser_id.to_string();
        }
        entry.visible = visible;
        Ok(Some(entry))
    }

    /// Removes the entire hosted entry associated with `edge_pid` and unlinks all member tabs.
    pub fn remove_pid(&mut self, edge_pid: u32) -> Option<HostedEntry<H>> {
        let removed = self.by_pid.remove(&edge_pid)?;
        self.by_browser.retain(|_, pid| *pid != edge_pid);
        Some(removed)
    }

    /// Removes the hosted entry referenced by `browser_id` (or optional `fallback_edge_pid`).
    pub fn remove_for_browser(
        &mut self,
        browser_id: &str,
        fallback_edge_pid: Option<u32>,
    ) -> Option<HostedEntry<H>> {
        let pid = self
            .by_browser
            .get(browser_id)
            .copied()
            .or(fallback_edge_pid)?;
        self.remove_pid(pid)
    }

    pub fn drain_all(&mut self) -> Vec<HostedEntry<H>> {
        self.by_browser.clear();
        self.by_pid.drain().map(|(_, entry)| entry).collect()
    }
}

#[cfg(not(windows))]
mod stub {
    use serde_json::{Value, json};

    #[tauri::command(rename_all = "snake_case")]
    pub async fn edge_host_attach(
        _browser_id: String,
        _edge_pid: u32,
        _bounds: Value,
        _visible: bool,
        _revision: Option<u64>,
    ) -> Result<Value, String> {
        Err("EdgeHost requires Windows".into())
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn edge_host_set_bounds(
        _browser_id: String,
        _bounds: Value,
        _visible: bool,
        _revision: Option<u64>,
    ) -> Result<(), String> {
        Err("EdgeHost requires Windows".into())
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn edge_host_set_visible(
        _browser_id: String,
        _visible: bool,
        _revision: Option<u64>,
    ) -> Result<(), String> {
        Err("EdgeHost requires Windows".into())
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn edge_host_focus(_browser_id: String) -> Result<(), String> {
        Err("EdgeHost requires Windows".into())
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn edge_host_detach(_browser_id: String) -> Result<Value, String> {
        Ok(json!({ "detached": false }))
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn edge_host_close(
        _browser_id: String,
        _edge_pid: Option<u32>,
    ) -> Result<Value, String> {
        Ok(json!({ "closed": false }))
    }

    #[allow(dead_code)]
    pub fn cleanup_all() {}
}

#[cfg(not(windows))]
pub use stub::*;

#[cfg(windows)]
pub use win::*;

#[cfg(windows)]
mod win {
    use super::*;
    use serde_json::{Value, json};
    use std::cell::RefCell;
    use std::time::Duration;
    use tauri::{Manager, WebviewWindow, WindowEvent};
    use tokio::sync::oneshot;
    use windows::{
        Win32::{
            Foundation::{HWND, LPARAM, WPARAM},
            UI::WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, EnumWindows, GW_OWNER, GWL_EXSTYLE, GWL_STYLE,
                GetClassNameW, GetWindow, GetWindowLongPtrW, GetWindowTextLengthW,
                GetWindowThreadProcessId, HWND_TOP, IsWindow, IsWindowVisible, MoveWindow,
                PostMessageW, SW_HIDE, SW_SHOW, SW_SHOWNA, SWP_ASYNCWINDOWPOS, SWP_FRAMECHANGED,
                SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE, SWP_NOZORDER,
                SWP_SHOWWINDOW, SetParent, SetWindowLongPtrW, SetWindowPos, ShowWindow,
                WINDOW_EX_STYLE, WM_CLOSE, WS_CAPTION, WS_CHILD, WS_CLIPCHILDREN,
                WS_CLIPSIBLINGS, WS_SYSMENU, WS_THICKFRAME,
            },
        },
        core::{BOOL, PCWSTR, Result as WinResult, w},
    };

    #[link(name = "user32")]
    unsafe extern "system" {
        fn SetFocus(hwnd: HWND) -> HWND;
    }

    const DETACH_LEFT: i32 = 120;
    const DETACH_TOP: i32 = 80;
    const DETACH_WIDTH: i32 = 1200;
    const DETACH_HEIGHT: i32 = 820;

    fn err(e: impl std::fmt::Display) -> String {
        format!("EdgeHost: {e}")
    }

    fn owner(webview: &tauri::Webview) -> Result<WebviewWindow, String> {
        crate::browser_dock::owner_shell(webview.app_handle(), webview, "main")
    }

    struct OwnedHwnd(HWND);
    impl OwnedHwnd {
        fn create(parent: HWND) -> WinResult<Self> {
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
                    SWP_ASYNCWINDOWPOS
                        | SWP_NOACTIVATE
                        | SWP_NOMOVE
                        | SWP_NOOWNERZORDER
                        | SWP_NOSIZE,
                );
                Ok(Self(hwnd))
            }
        }
        fn handle(&self) -> HWND {
            self.0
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

    struct WinEdgeHandle {
        window: WebviewWindow,
        host: OwnedHwnd,
        edge_hwnd: HWND,
        orig_style: isize,
        orig_ex_style: isize,
    }

    impl WinEdgeHandle {
        fn is_alive(&self) -> bool {
            !self.edge_hwnd.is_invalid() && unsafe { IsWindow(Some(self.edge_hwnd)).as_bool() }
        }

        fn apply_layout(&self, bounds: Bounds, visible: bool) {
            if !self.is_alive() {
                return;
            }
            let scale = self.window.scale_factor().unwrap_or(1.0);
            let rect = bounds.physical_rect(scale);
            let show = visible && rect.width > 0 && rect.height > 0;
            unsafe {
                if show {
                    let _ = SetWindowPos(
                        self.host.handle(),
                        Some(HWND_TOP),
                        rect.x,
                        rect.y,
                        rect.width,
                        rect.height,
                        SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_SHOWWINDOW,
                    );
                    let _ = MoveWindow(self.edge_hwnd, 0, 0, rect.width, rect.height, true);
                    let _ = ShowWindow(self.edge_hwnd, SW_SHOWNA);
                } else {
                    let _ = ShowWindow(self.host.handle(), SW_HIDE);
                    if rect.width > 0 && rect.height > 0 {
                        let _ = MoveWindow(self.edge_hwnd, 0, 0, rect.width, rect.height, false);
                    }
                }
            }
        }

        fn apply_visible(&self, bounds: Bounds, visible: bool) {
            if !self.is_alive() {
                return;
            }
            let scale = self.window.scale_factor().unwrap_or(1.0);
            let rect = bounds.physical_rect(scale);
            let show = visible && rect.width > 0 && rect.height > 0;
            unsafe {
                if show {
                    let _ = SetWindowPos(
                        self.host.handle(),
                        Some(HWND_TOP),
                        rect.x,
                        rect.y,
                        rect.width,
                        rect.height,
                        SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_SHOWWINDOW,
                    );
                    let _ = ShowWindow(self.host.handle(), SW_SHOWNA);
                    let _ = MoveWindow(self.edge_hwnd, 0, 0, rect.width, rect.height, true);
                    let _ = ShowWindow(self.edge_hwnd, SW_SHOWNA);
                } else {
                    let _ = ShowWindow(self.host.handle(), SW_HIDE);
                }
            }
        }

        fn focus(&self, bounds: Bounds) {
            if !self.is_alive() {
                return;
            }
            self.apply_visible(bounds, true);
            unsafe {
                let _ = SetFocus(self.edge_hwnd);
            }
        }

        /// Un-parents the Edge window and restores its original top-level styles.
        /// Must run before `self.host` is dropped so `DestroyWindow(host_hwnd)` never
        /// tears down the reparented Edge window.
        fn detach_and_restore(self, move_on_screen: bool) {
            if self.is_alive() {
                unsafe {
                    let _ = SetParent(self.edge_hwnd, None);
                    let _ = SetWindowLongPtrW(self.edge_hwnd, GWL_STYLE, self.orig_style);
                    let _ = SetWindowLongPtrW(self.edge_hwnd, GWL_EXSTYLE, self.orig_ex_style);
                    if move_on_screen {
                        let _ = SetWindowPos(
                            self.edge_hwnd,
                            Some(HWND_TOP),
                            DETACH_LEFT,
                            DETACH_TOP,
                            DETACH_WIDTH,
                            DETACH_HEIGHT,
                            SWP_FRAMECHANGED | SWP_SHOWWINDOW,
                        );
                        let _ = ShowWindow(self.edge_hwnd, SW_SHOW);
                    } else {
                        let _ = SetWindowPos(
                            self.edge_hwnd,
                            None,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                        );
                    }
                }
            }
            drop(self.host);
        }

        fn detach_and_close(self) {
            let edge_hwnd = self.edge_hwnd;
            let alive = self.is_alive();
            self.detach_and_restore(false);
            if alive {
                unsafe {
                    let _ = PostMessageW(Some(edge_hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
                }
            }
        }
    }

    thread_local! {
        static HOSTED: RefCell<EdgeHostTable<WinEdgeHandle>> = RefCell::new(EdgeHostTable::default());
    }

    struct SearchState {
        target_pid: u32,
        preferred: Option<HWND>,
        visible_fallback: Option<HWND>,
        hidden_fallback: Option<HWND>,
    }

    unsafe extern "system" fn enum_edge_windows(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = unsafe { &mut *(lparam.0 as *mut SearchState) };
        let mut pid: u32 = 0;
        unsafe {
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if pid != state.target_pid {
            return BOOL(1);
        }
        let owner = unsafe { GetWindow(hwnd, GW_OWNER).unwrap_or_default() };
        if !owner.is_invalid() && !owner.0.is_null() {
            return BOOL(1);
        }
        let mut class_buf = [0u16; 64];
        let len = unsafe { GetClassNameW(hwnd, &mut class_buf) } as usize;
        if len == 0 {
            return BOOL(1);
        }
        let class_name = String::from_utf16_lossy(&class_buf[..len]);
        if class_name != "Chrome_WidgetWin_1" {
            return BOOL(1);
        }
        let visible = unsafe { IsWindowVisible(hwnd).as_bool() };
        let title_len = unsafe { GetWindowTextLengthW(hwnd) };
        let style = unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) as u32 };
        let has_frame = (style & (WS_CAPTION.0 | WS_THICKFRAME.0 | WS_SYSMENU.0)) != 0;

        if visible && title_len > 0 {
            state.preferred = Some(hwnd);
            return BOOL(0);
        }
        if visible && has_frame && state.visible_fallback.is_none() {
            state.visible_fallback = Some(hwnd);
        } else if !visible && has_frame && title_len > 0 && state.hidden_fallback.is_none() {
            state.hidden_fallback = Some(hwnd);
        }
        BOOL(1)
    }

    fn find_edge_window(edge_pid: u32) -> Option<isize> {
        let mut state = SearchState {
            target_pid: edge_pid,
            preferred: None,
            visible_fallback: None,
            hidden_fallback: None,
        };
        unsafe {
            let _ = EnumWindows(
                Some(enum_edge_windows),
                LPARAM(&mut state as *mut SearchState as isize),
            );
        }
        state
            .preferred
            .or(state.visible_fallback)
            .or(state.hidden_fallback)
            .map(|h| h.0 as isize)
    }

    fn attach_hwnd_on_main(
        window: WebviewWindow,
        browser_id: String,
        edge_pid: u32,
        edge_hwnd_raw: isize,
        bounds: Bounds,
        visible: bool,
        revision: Option<u64>,
    ) -> Result<isize, String> {
        HOSTED.with_borrow_mut(|table| {
            // Re-check if already attached by a concurrent attach or sibling tab.
            if let Some(existing) = table.get_by_pid(edge_pid) {
                if existing.handle.is_alive() {
                    let entry = table
                        .attach_existing(&browser_id, edge_pid, bounds, visible, revision)
                        .ok_or_else(|| err("Concurrent Edge host state lost"))?;
                    entry.handle.apply_layout(entry.bounds, entry.visible);
                    return Ok(entry.handle.edge_hwnd.0 as isize);
                }
                if let Some(stale) = table.remove_pid(edge_pid) {
                    drop(stale.handle.host);
                }
            }

            let edge_hwnd = HWND(edge_hwnd_raw as *mut std::ffi::c_void);
            if edge_hwnd.is_invalid() || !unsafe { IsWindow(Some(edge_hwnd)).as_bool() } {
                return Err(err("Edge window closed before attach"));
            }

            let parent = window.hwnd().map_err(err)?;
            let host = OwnedHwnd::create(parent).map_err(err)?;
            let host_hwnd = host.handle();

            unsafe {
                let orig_style = GetWindowLongPtrW(edge_hwnd, GWL_STYLE);
                let orig_ex_style = GetWindowLongPtrW(edge_hwnd, GWL_EXSTYLE);
                let (new_style, new_ex_style) = compute_embedded_styles(orig_style, orig_ex_style);

                let _ = SetWindowLongPtrW(edge_hwnd, GWL_STYLE, new_style);
                let _ = SetWindowLongPtrW(edge_hwnd, GWL_EXSTYLE, new_ex_style);
                let _ = SetParent(edge_hwnd, Some(host_hwnd));
                let _ = SetWindowPos(
                    edge_hwnd,
                    None,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );

                let handle = WinEdgeHandle {
                    window,
                    host,
                    edge_hwnd,
                    orig_style,
                    orig_ex_style,
                };
                let entry =
                    table.insert_new(&browser_id, edge_pid, handle, bounds, visible, revision);
                entry.handle.apply_layout(entry.bounds, entry.visible);
                Ok(entry.handle.edge_hwnd.0 as isize)
            }
        })
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn edge_host_attach(
        webview: tauri::Webview,
        browser_id: String,
        edge_pid: u32,
        bounds: Value,
        visible: bool,
        revision: Option<u64>,
    ) -> Result<Value, String> {
        if !valid_browser_id(&browser_id) || edge_pid == 0 {
            return Err(err("Invalid browser_id or edge_pid"));
        }
        let bounds = Bounds::parse(&bounds)?;
        let window = owner(&webview)?;

        // Fast path: if this edge_pid is already attached and live, reuse immediately on main thread.
        let (fast_tx, fast_rx) = oneshot::channel::<Option<isize>>();
        let fast_browser_id = browser_id.clone();
        window
            .run_on_main_thread(move || {
                let reused = HOSTED.with_borrow_mut(|table| {
                    if let Some(existing) = table.get_by_pid(edge_pid) {
                        if existing.handle.is_alive() {
                            if let Some(entry) = table.attach_existing(
                                &fast_browser_id,
                                edge_pid,
                                bounds,
                                visible,
                                revision,
                            ) {
                                entry.handle.apply_layout(entry.bounds, entry.visible);
                                return Some(entry.handle.edge_hwnd.0 as isize);
                            }
                        } else if let Some(stale) = table.remove_pid(edge_pid) {
                            drop(stale.handle.host);
                        }
                    }
                    None
                });
                let _ = fast_tx.send(reused);
            })
            .map_err(err)?;

        if let Some(hwnd) = fast_rx.await.map_err(err)? {
            return Ok(json!({ "attached": true, "hwnd": hwnd }));
        }

        // Poll up to 5s in 100ms ticks while Edge finishes creating its top-level Chrome_WidgetWin_1.
        let mut found: Option<isize> = None;
        for attempt in 0..50 {
            if let Some(hwnd) = find_edge_window(edge_pid) {
                found = Some(hwnd);
                break;
            }
            if attempt + 1 < 50 {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
        let Some(edge_hwnd_raw) = found else {
            return Err(err(format!(
                "Timed out waiting for Chrome_WidgetWin_1 window for PID {edge_pid}"
            )));
        };

        let (tx, rx) = oneshot::channel();
        let attach_window = window.clone();
        window
            .run_on_main_thread(move || {
                let res = attach_hwnd_on_main(
                    attach_window,
                    browser_id,
                    edge_pid,
                    edge_hwnd_raw,
                    bounds,
                    visible,
                    revision,
                );
                let _ = tx.send(res);
            })
            .map_err(err)?;

        let hwnd = rx.await.map_err(err)??;
        Ok(json!({ "attached": true, "hwnd": hwnd }))
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn edge_host_set_bounds(
        webview: tauri::Webview,
        browser_id: String,
        bounds: Value,
        visible: bool,
        revision: Option<u64>,
    ) -> Result<(), String> {
        if !valid_browser_id(&browser_id) {
            return Err(err("Invalid browser_id"));
        }
        let bounds = Bounds::parse(&bounds)?;
        let window = owner(&webview)?;
        let (tx, rx) = oneshot::channel();
        window
            .run_on_main_thread(move || {
                let res = HOSTED.with_borrow_mut(|table| {
                    match table.update_bounds(&browser_id, bounds, visible, revision) {
                        Ok(Some(entry)) => {
                            entry.handle.apply_layout(entry.bounds, entry.visible);
                            Ok(())
                        }
                        Ok(None) => Ok(()),
                        Err(()) => {
                            if visible {
                                Err(err("Edge host not attached"))
                            } else {
                                Ok(())
                            }
                        }
                    }
                });
                let _ = tx.send(res);
            })
            .map_err(err)?;
        rx.await.map_err(err)?
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn edge_host_set_visible(
        webview: tauri::Webview,
        browser_id: String,
        visible: bool,
        revision: Option<u64>,
    ) -> Result<(), String> {
        if !valid_browser_id(&browser_id) {
            return Err(err("Invalid browser_id"));
        }
        let window = owner(&webview)?;
        let (tx, rx) = oneshot::channel();
        window
            .run_on_main_thread(move || {
                let res = HOSTED.with_borrow_mut(|table| {
                    match table.update_visible(&browser_id, visible, revision) {
                        Ok(Some(entry)) => {
                            entry.handle.apply_visible(entry.bounds, entry.visible);
                            Ok(())
                        }
                        Ok(None) | Err(()) => Ok(()),
                    }
                });
                let _ = tx.send(res);
            })
            .map_err(err)?;
        rx.await.map_err(err)?
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn edge_host_focus(
        webview: tauri::Webview,
        browser_id: String,
    ) -> Result<(), String> {
        if !valid_browser_id(&browser_id) {
            return Err(err("Invalid browser_id"));
        }
        let window = owner(&webview)?;
        let (tx, rx) = oneshot::channel();
        window
            .run_on_main_thread(move || {
                HOSTED.with_borrow_mut(|table| {
                    if let Some(entry) = table.get_by_browser(&browser_id) {
                        entry.handle.focus(entry.bounds);
                    }
                });
                let _ = tx.send(());
            })
            .map_err(err)?;
        rx.await.map_err(err)?;
        Ok(())
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn edge_host_detach(
        webview: tauri::Webview,
        browser_id: String,
    ) -> Result<Value, String> {
        if !valid_browser_id(&browser_id) {
            return Err(err("Invalid browser_id"));
        }
        let window = owner(&webview)?;
        let (tx, rx) = oneshot::channel();
        window
            .run_on_main_thread(move || {
                let detached = HOSTED.with_borrow_mut(|table| {
                    if let Some(entry) = table.remove_for_browser(&browser_id, None) {
                        entry.handle.detach_and_restore(true);
                        true
                    } else {
                        false
                    }
                });
                let _ = tx.send(detached);
            })
            .map_err(err)?;
        let detached = rx.await.map_err(err)?;
        Ok(json!({ "detached": detached }))
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn edge_host_close(
        webview: tauri::Webview,
        browser_id: String,
        edge_pid: Option<u32>,
    ) -> Result<Value, String> {
        if !valid_browser_id(&browser_id) {
            return Err(err("Invalid browser_id"));
        }
        let window = owner(&webview)?;
        let (tx, rx) = oneshot::channel();
        window
            .run_on_main_thread(move || {
                let closed = HOSTED.with_borrow_mut(|table| {
                    if let Some(entry) = table.remove_for_browser(&browser_id, edge_pid) {
                        entry.handle.detach_and_close();
                        true
                    } else {
                        false
                    }
                });
                let _ = tx.send(closed);
            })
            .map_err(err)?;
        let closed = rx.await.map_err(err)?;
        Ok(json!({ "closed": closed }))
    }

    pub fn cleanup_all() {
        let entries = HOSTED.with_borrow_mut(|table| table.drain_all());
        for entry in entries {
            entry.handle.detach_and_close();
        }
    }

    pub fn watch_main(window: &WebviewWindow) {
        window.on_window_event(|event| match event {
            WindowEvent::ScaleFactorChanged { .. } => {
                HOSTED.with_borrow(|table| {
                    for entry in table.values() {
                        entry.handle.apply_layout(entry.bounds, entry.visible);
                    }
                });
            }
            WindowEvent::Destroyed => cleanup_all(),
            _ => (),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn bounds_parse_and_physical_conversion() {
        let b = Bounds::parse(&json!({ "x": 10.5, "y": 42.0, "width": 640.0, "height": 480.0 }))
            .unwrap();
        assert_eq!(
            b.physical_rect(1.0),
            PhysicalRect {
                x: 11,
                y: 42,
                width: 640,
                height: 480
            }
        );
        assert_eq!(
            b.physical_rect(1.5),
            PhysicalRect {
                x: 16,
                y: 63,
                width: 960,
                height: 720
            }
        );
        assert_eq!(
            b.physical_rect(1.25),
            PhysicalRect {
                x: 13,
                y: 53,
                width: 800,
                height: 600
            }
        );
        assert_eq!(b.physical_rect(0.0), b.physical_rect(1.0));

        assert!(Bounds::parse(&json!({ "x": 0, "y": 0, "width": -1, "height": 100 })).is_err());
        assert!(Bounds::parse(&json!({ "x": 0, "y": 0, "width": 100 })).is_err());
        assert!(
            Bounds::parse(&json!({ "x": 200_000, "y": 0, "width": 100, "height": 100 })).is_err()
        );
    }

    #[test]
    fn embedded_style_masks_strip_top_level_chrome_and_taskbar_entry() {
        let orig_style = (STYLE_WS_POPUP
            | STYLE_WS_CAPTION
            | STYLE_WS_THICKFRAME
            | STYLE_WS_MINIMIZEBOX
            | STYLE_WS_MAXIMIZEBOX
            | STYLE_WS_SYSMENU
            | 0x1000_0000) as usize as isize;
        let orig_ex_style = EX_STYLE_WS_EX_APPWINDOW as usize as isize;

        let (embedded_style, embedded_ex_style) =
            compute_embedded_styles(orig_style, orig_ex_style);
        let s = embedded_style as u32;
        let ex = embedded_ex_style as u32;

        assert_eq!(s & STRIP_STYLE_MASK, 0);
        assert_eq!(s & ADD_STYLE_MASK, ADD_STYLE_MASK);
        // Preserves non-frame flags like WS_VISIBLE (0x1000_0000)
        assert_ne!(s & 0x1000_0000, 0);

        assert_eq!(ex & EX_STYLE_WS_EX_APPWINDOW, 0);
        assert_ne!(ex & EX_STYLE_WS_EX_TOOLWINDOW, 0);
    }

    #[test]
    fn shared_pid_state_transitions_protect_active_owner_and_clean_up() {
        let mut table: EdgeHostTable<isize> = EdgeHostTable::default();
        let rect_a = Bounds {
            x: 100.0,
            y: 50.0,
            width: 600.0,
            height: 500.0,
        };
        let rect_b = Bounds {
            x: 120.0,
            y: 60.0,
            width: 800.0,
            height: 600.0,
        };

        // 1. Tab A attaches PID 4242 -> HWND 0xBEEF
        let entry = table.insert_new("tab-a", 4242, 0xBEEF, rect_a, true, Some(10));
        assert_eq!(entry.owner_browser_id, "tab-a");
        assert_eq!(entry.handle, 0xBEEF);

        // 2. Tab B attaches to the same Edge PID 4242 -> shares HWND without losing it
        let shared = table
            .attach_existing("tab-b", 4242, rect_b, true, Some(11))
            .expect("must share existing PID entry");
        assert_eq!(shared.handle, 0xBEEF);
        assert_eq!(shared.owner_browser_id, "tab-b");
        assert!(shared.members.contains("tab-a"));
        assert!(shared.members.contains("tab-b"));

        // 3. Stale unmount hide from Tab A must NOT hide Tab B's active shared Edge window!
        let ignored = table.update_visible("tab-a", false, Some(12)).unwrap();
        assert!(ignored.is_none());
        assert!(table.get_by_pid(4242).unwrap().visible);

        // 4. Stale lower revision from Tab B is ignored
        let stale_rev = table.update_bounds("tab-b", rect_a, true, Some(9)).unwrap();
        assert!(stale_rev.is_none());

        // 5. Higher revision resize & occlusion hide from Tab B takes effect immediately
        let hidden = table.update_visible("tab-b", false, Some(15)).unwrap();
        assert!(hidden.is_some());
        assert!(!table.get_by_pid(4242).unwrap().visible);

        // 6. Tab A becoming visible again reclaims ownership cleanly
        let reclaimed = table
            .update_bounds("tab-a", rect_a, true, Some(16))
            .unwrap()
            .unwrap();
        assert_eq!(reclaimed.owner_browser_id, "tab-a");
        assert!(reclaimed.visible);

        // 7. Close by an unattached sibling tab ID using fallback edge_pid cleans up all links
        let closed = table
            .remove_for_browser("tab-c-never-mounted", Some(4242))
            .expect("must resolve by fallback edge_pid");
        assert_eq!(closed.handle, 0xBEEF);
        assert!(table.get_by_browser("tab-a").is_none());
        assert!(table.get_by_browser("tab-b").is_none());
        assert!(table.get_by_pid(4242).is_none());

        // 8. Re-attach and drain_all cleans up everything on app exit
        table.insert_new("tab-d", 9001, 0xCAFE, rect_a, true, Some(1));
        let drained = table.drain_all();
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].handle, 0xCAFE);
        assert!(table.get_by_pid(9001).is_none());
    }
}
