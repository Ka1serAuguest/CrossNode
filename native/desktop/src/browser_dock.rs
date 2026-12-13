//! Desktop geometry belongs to the shell; browser content remains in the Owner
//! page and is rendered from the same isolated Page used by the Agent.
use std::{path::PathBuf, sync::{Mutex, atomic::{AtomicBool, AtomicU64, Ordering}}, time::Duration};
use serde_json::{Value, json};
use tauri::{Manager, WebviewWindow, WebviewWindowBuilder, WebviewUrl};
use windows::core::Interface;

const VIEWER: &str = "browser-dock";
const GAP: f64 = 12.0;
#[derive(Default)]
pub struct ShellWindows(Mutex<std::collections::HashMap<String,WebviewWindow>>);
pub fn register_shell(app:&tauri::AppHandle,window:&WebviewWindow){
    if let Some(registry)=app.try_state::<ShellWindows>(){if let Ok(mut all)=registry.0.lock(){all.insert(window.label().into(),window.clone());}}
    // The application shell follows Windows display scaling, not webpage zoom.
    let _=window.with_webview(|native|unsafe{
        let controller=native.controller();let _=controller.SetZoomFactor(1.0);
        if let Ok(core)=controller.CoreWebView2(){if let Ok(settings)=core.Settings(){
            let _=settings.SetIsZoomControlEnabled(false);
            if option_env!("CROSSNODE_PACKAGED")==Some("1") || crate::protected::is_protected() {
                let _=settings.SetAreDevToolsEnabled(false);
            }
            if crate::protected::is_protected() {
                let _=settings.SetAreDefaultContextMenusEnabled(false);
                if let Ok(settings3)=settings.cast::<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3>(){
                    let _=settings3.SetAreBrowserAcceleratorKeysEnabled(false);
                }
            }
        }}
    });
}
pub fn shell_window(app:&tauri::AppHandle,label:&str)->Option<WebviewWindow>{
    app.try_state::<ShellWindows>().and_then(|registry|registry.0.lock().ok().and_then(|all|all.get(label).cloned()))
}
fn destroy_viewer(app:&tauri::AppHandle){
    // A detached window is only a presentation host. Its Page must survive closing it.
    let viewer=app.try_state::<ShellWindows>().and_then(|registry|registry.0.lock().ok().and_then(|mut all|all.remove(VIEWER)));
    if let Some(viewer)=viewer{let _=viewer.destroy();}
}
pub(crate) fn owner_shell(app:&tauri::AppHandle,webview:&tauri::Webview,label:&str)->Result<WebviewWindow,String>{
    let dock=app.state::<BrowserDock>();
    if webview.label()!=label || webview.window().label()!=label || webview.url().map_err(error)?.origin()!=dock.owner_url.origin(){return Err("DESKTOP_BROWSER_SCOPE_DENIED".into());}
    shell_window(app,label).ok_or_else(||"DESKTOP_WINDOW_CLOSED".into())
}

#[derive(Clone, Debug, PartialEq)]
struct Target { project_id: String, kind: String, id: String }
impl Target {
    fn parse(value: &Value) -> Result<Self, String> {
        fn field(value: &Value, key: &str) -> Result<String, String> {
            let s = value[key].as_str().ok_or("INVALID_BROWSER_TARGET")?;
            if s.is_empty() || s.len() > 512 || s.chars().any(char::is_control) {
                return Err("INVALID_BROWSER_TARGET".into());
            }
            Ok(s.into())
        }
        let target = Self { project_id: field(value, "project_id")?, kind: field(value, "kind")?, id: field(value, "id")? };
        if !matches!(target.kind.as_str(), "conversation" | "team_conversation") {
            return Err("INVALID_BROWSER_TARGET".into());
        }
        Ok(target)
    }
    fn json(&self) -> Value { json!({"project_id":self.project_id,"kind":self.kind,"id":self.id}) }
    fn fragment(&self) -> String {
        fn segment(value: &str) -> String {
            value.bytes().map(|byte| {
                if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
                    (byte as char).to_string()
                } else { format!("%{byte:02X}") }
            }).collect()
        }
        format!("/browser-dock/{}/{}/{}", segment(&self.project_id), self.kind, segment(&self.id))
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Geometry {
    x: i32, y: i32, inner_width: u32, inner_height: u32,
    outer_width: u32, outer_height: u32, scale: f64, maximized: bool, fullscreen: bool,
}
impl Geometry {
    fn read(window: &WebviewWindow) -> Result<Self, String> {
        let p = window.outer_position().map_err(error)?;
        let inner = window.inner_size().map_err(error)?;
        let outer = window.outer_size().map_err(error)?;
        Ok(Self { x:p.x, y:p.y, inner_width:inner.width, inner_height:inner.height,
            outer_width:outer.width, outer_height:outer.height,
            scale:window.scale_factor().map_err(error)?,
            maximized:window.is_maximized().map_err(error)?, fullscreen:window.is_fullscreen().map_err(error)? })
    }
    fn matches(&self, other: &Self) -> bool {
        (self.x-other.x).abs() <= 1 && (self.y-other.y).abs() <= 1
            && self.inner_width.abs_diff(other.inner_width) <= 1
            && self.inner_height.abs_diff(other.inner_height) <= 1
            && self.outer_width.abs_diff(other.outer_width) <= 1
            && self.outer_height.abs_diff(other.outer_height) <= 1
            && (self.scale-other.scale).abs() < 0.0001
            && self.maximized == other.maximized && self.fullscreen == other.fullscreen
    }
    fn css_width(&self) -> f64 { f64::from(self.inner_width) / self.scale }
    fn apply(&self, window: &WebviewWindow) -> Result<(), String> {
        if crate::window_state::apply_outer_bounds(window, self.x, self.y, self.outer_width, self.outer_height) {
            return Ok(());
        }
        window.set_size(tauri::PhysicalSize::new(self.inner_width, self.inner_height)).map_err(error)?;
        window.set_position(tauri::PhysicalPosition::new(self.x, self.y)).map_err(error)
    }
}
#[derive(Clone, Copy, Debug)]
struct WorkArea { x: i32, y: i32, width: u32, height: u32 }
fn work_area(window: &WebviewWindow) -> Result<WorkArea, String> {
    let monitor = window.current_monitor().map_err(error)?.ok_or("MONITOR_UNAVAILABLE")?;
    let work = monitor.work_area();
    Ok(WorkArea { x:work.position.x, y:work.position.y, width:work.size.width, height:work.size.height })
}
fn split_work_area_for_edge(work: WorkArea, scale: f64) -> Result<(WorkArea, Value), String> {
    if !scale.is_finite() || scale <= 0.0 || work.width < 400 || work.height < 200 {
        return Err("MONITOR_UNAVAILABLE".into());
    }
    let left_width = work.width / 2;
    let right_x = work.x + (left_width as i32);
    let right_width = work.width - left_width;
    let left_phys = WorkArea {
        x: work.x,
        y: work.y,
        width: left_width,
        height: work.height,
    };
    let right_logical = json!({
        "left": (f64::from(right_x) / scale).round() as i32,
        "top": (f64::from(work.y) / scale).round() as i32,
        "width": ((f64::from(right_width) / scale).round() as i32).max(200),
        "height": ((f64::from(work.height) / scale).round() as i32).max(200),
    });
    Ok((left_phys, right_logical))
}
fn expansion(base: Geometry, work: WorkArea, panel_width: f64) -> Option<Geometry> {
    if base.maximized || base.fullscreen || !base.scale.is_finite() || base.scale <= 0.0 { return None; }
    let extra = ((panel_width + GAP) * base.scale).round() as u32;
    let inner_width = base.inner_width.checked_add(extra)?;
    let outer_width = base.outer_width.checked_add(extra)?;
    if outer_width > work.width || base.outer_height > work.height { return None; }
    let max_x = i64::from(work.x) + i64::from(work.width - outer_width);
    let max_y = i64::from(work.y) + i64::from(work.height - base.outer_height);
    Some(Geometry { x:i64::from(base.x).clamp(i64::from(work.x),max_x) as i32,
        y:i64::from(base.y).clamp(i64::from(work.y),max_y) as i32,
        inner_width, outer_width, ..base })
}
fn error(value: impl std::fmt::Display) -> String { format!("DESKTOP_BROWSER_DOCK: {value}") }

#[derive(Clone, Copy, Debug, PartialEq)]
enum Mode { Expanded, Detached }
#[derive(Clone, Debug)]
struct OpenDock {
    mode: Mode, target: Target, original: Geometry, last_seen: Geometry,
    last_applied: Geometry, main_width: f64, panel_width: f64, user_adjusted: bool,
}
#[derive(Default)]
struct DockState {
    open: Option<OpenDock>, last_target: Option<Target>, sequence: u64, viewer_generation: u64,
}
pub struct BrowserDock {
    owner_url: tauri::Url, data_directory: PathBuf, state: Mutex<DockState>,
    // Read on the UI thread during CloseRequested; kept separate from `state` so
    // it is never blocked by background `Geometry::read` / viewer UI round-trips.
    size_expansion: Mutex<Option<(Geometry, Geometry)>>,
    geometry_generation: AtomicU64, geometry_worker: AtomicBool,
    smoke_mode: bool, smoke_listener_ready: AtomicBool, smoke_closed_received: AtomicBool,
}
impl BrowserDock {
    pub fn new(mut owner_url: tauri::Url, data_directory: PathBuf, smoke_mode: bool) -> Self {
        // The one-time launch token is never copied to a second window.
        owner_url.set_path("/"); owner_url.set_query(None); owner_url.set_fragment(None);
        Self { owner_url, data_directory, state:Mutex::new(DockState::default()),
            size_expansion:Mutex::new(None),
            geometry_generation:AtomicU64::new(0), geometry_worker:AtomicBool::new(false),
            smoke_mode, smoke_listener_ready:AtomicBool::new(false), smoke_closed_received:AtomicBool::new(false) }
    }
    fn set_size_expansion(&self, value: Option<(Geometry, Geometry)>) {
        if let Ok(mut slot) = self.size_expansion.lock() { *slot = value; }
    }
    fn current_size_expansion(&self) -> Option<(Geometry, Geometry)> {
        self.size_expansion.lock().ok().and_then(|slot| *slot)
    }
    fn authorize(&self, window: &WebviewWindow, label: &str) -> Result<(), String> {
        if window.label() != label || window.url().map_err(error)?.origin() != self.owner_url.origin() {
            return Err("DESKTOP_BROWSER_SCOPE_DENIED".into());
        }
        Ok(())
    }
    fn snapshot(state: &DockState, current: Geometry) -> Value {
        match &state.open {
            Some(open) => json!({"mode":if open.mode==Mode::Expanded {"expanded"} else {"detached"},
                "main_width":open.main_width,"panel_width":open.panel_width,"gap":GAP,
                "target":open.target.json(),"sequence":state.sequence,"user_adjusted":open.user_adjusted}),
            None => json!({"mode":"closed","main_width":current.css_width(),"panel_width":0,"gap":GAP,
                "target":state.last_target.as_ref().map(Target::json),"sequence":state.sequence,"user_adjusted":false}),
        }
    }
    fn emit(app: &tauri::AppHandle, value: &Value, viewer_closed: bool) {
        if let Some(main) = shell_window(app,"main") {
            let _ = main.eval(format!("window.dispatchEvent(new CustomEvent('crossnode:browser-dock-changed',{{detail:{value}}}));"));
            if viewer_closed {
                let mut closed = value.clone(); closed["reason"] = json!("viewer_closed");
                let _ = main.eval(format!("window.dispatchEvent(new CustomEvent('crossnode:browser-dock-closed',{{detail:{closed}}}));"));
            }
        }
    }
    fn close_locked(&self, app: &tauri::AppHandle, main: &WebviewWindow, state: &mut DockState) -> Result<Value, String> {
        // The embedded tools panel also sends a legacy dock-close request. An
        // already closed dock has nothing to restore.
        let Some(open) = state.open.clone() else {
            return Ok(Self::snapshot(state, Geometry::read(main)?));
        };
        let current = Geometry::read(main)?;
        if open.mode == Mode::Expanded && !open.user_adjusted && current.matches(&open.last_applied) {
            // A user's move, resize, maximize or DPI change must never be undone.
            open.original.apply(main)?;
            self.set_size_expansion(None);
        }
        state.open = None;
        state.sequence += 1;
        destroy_viewer(app);
        Ok(Self::snapshot(state, Geometry::read(main)?))
    }
    fn ensure_viewer(&self, app: &tauri::AppHandle, main: &WebviewWindow, state: &mut DockState, target: &Target, panel_width: f64) -> Result<(), String> {
        let mut url = self.owner_url.clone(); url.set_fragment(Some(&target.fragment()));
        if let Some(viewer) = shell_window(app,VIEWER) {
            if viewer.url().map_err(error)? != url { viewer.navigate(url).map_err(error)?; }
            viewer.show().map_err(error)?;
            return Ok(());
        }
        state.viewer_generation += 1;
        let generation = state.viewer_generation;
        let origin = self.owner_url.origin();
        let bg = main
            .theme()
            .ok()
            .map(crate::window_state::background_color_for_theme)
            .unwrap_or(crate::window_state::DARK_BG);
        let viewer = WebviewWindowBuilder::new(app, VIEWER, WebviewUrl::External(url))
            .title("Crossnode · 工具").visible(false).focused(false)
            .background_color(bg)
            .inner_size(panel_width, 800.0).min_inner_size(320.0, 320.0)
            .data_directory(self.data_directory.clone()).owner(main).map_err(error)?
            .initialization_script(bridge_script(VIEWER))
            .initialization_script(include_str!("../theme-bridge.js"))
            .initialization_script(if crate::protected::is_protected() {
                include_str!("../protected-bridge.js")
            } else {
                ""
            })
            .on_new_window(crate::external_links::new_window(origin.ascii_serialization()))
            .on_navigation(move |url| url.origin() == origin)
            .build().map_err(error)?;
        register_shell(app,&viewer);
        let handle = app.clone();
        viewer.on_window_event(move |event| {
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    // Never block the window event thread while another command is
                    // waiting for WebView2 creation or a geometry update.
                    let handle = handle.clone();
                    std::thread::spawn(move || {
                        let dock = handle.state::<BrowserDock>();
                        let _ = dock.close_viewer(&handle, Some(generation));
                    });
                }
                tauri::WindowEvent::ThemeChanged(theme) => {
                    if let Some(win) = shell_window(&handle, VIEWER) {
                        let _ = win.set_background_color(Some(
                            crate::window_state::background_color_for_theme(*theme),
                        ));
                    }
                }
                _ => {}
            }
        });
        let placed = (|| {
        let work = work_area(main)?;
        viewer.set_position(tauri::PhysicalPosition::new(work.x, work.y)).map_err(error)?;
        let scale = viewer.scale_factor().map_err(error)?;
        let before = Geometry::read(&viewer)?;
        let frame_w = before.outer_width.saturating_sub(before.inner_width);
        let frame_h = before.outer_height.saturating_sub(before.inner_height);
        let width = ((panel_width * scale).round() as u32).min(work.width.saturating_sub(frame_w));
        let main_geometry = Geometry::read(main)?;
        let height = main_geometry.inner_height.min(work.height.saturating_sub(frame_h));
        viewer.set_min_size(Some(tauri::PhysicalSize::new(((320.0*scale) as u32).min(width), ((320.0*scale) as u32).min(height)))).map_err(error)?;
        viewer.set_size(tauri::PhysicalSize::new(width, height)).map_err(error)?;
        let outer = viewer.outer_size().map_err(error)?;
        let x = (i64::from(main_geometry.x) + i64::from(main_geometry.outer_width))
            .min(i64::from(work.x) + i64::from(work.width.saturating_sub(outer.width)))
            .max(i64::from(work.x)) as i32;
        let y = i64::from(main_geometry.y).clamp(i64::from(work.y), i64::from(work.y)+i64::from(work.height.saturating_sub(outer.height))) as i32;
        viewer.set_position(tauri::PhysicalPosition::new(x,y)).map_err(error)?;
        viewer.show().map_err(error)
        })();
        if placed.is_err() { destroy_viewer(app); }
        placed
    }
    fn set(&self, app: &tauri::AppHandle, main: &WebviewWindow, request: Value) -> Result<Value, String> {
        self.authorize(main, "main")?;
        let open = request["open"].as_bool().ok_or("INVALID_BROWSER_DOCK_REQUEST")?;
        let requested_target = request.get("target").filter(|v| !v.is_null()).map(Target::parse).transpose()?;
        let mut state = self.state.lock().map_err(error)?;
        if !open {
            // A stale React cleanup for task A cannot close task B's new panel.
            if let (Some(target),Some(active)) = (&requested_target,&state.open) {
                if *target != active.target { return Ok(Self::snapshot(&state, Geometry::read(main)?)); }
            }
            let value = self.close_locked(app,main,&mut state)?;
            Self::emit(app,&value,false); return Ok(value);
        }
        let target = requested_target.ok_or("INVALID_BROWSER_TARGET")?;
        let width = request.get("width").and_then(Value::as_f64).unwrap_or(480.0);
        if !width.is_finite() || !(320.0..=1200.0).contains(&width) { return Err("INVALID_BROWSER_DOCK_WIDTH".into()); }
        let current = Geometry::read(main)?;
        let previous = state.open.clone();
        let mut base = current;
        let original = previous.as_ref().map(|v|v.original).unwrap_or(current);
        let user_adjusted = previous.as_ref().is_some_and(|v|v.user_adjusted || !current.matches(&v.last_seen));
        if let Some(previous) = &previous {
            if previous.mode == Mode::Expanded && !current.maximized && !current.fullscreen {
                let extra = ((previous.panel_width+GAP)*current.scale).round() as u32;
                base.inner_width = current.inner_width.saturating_sub(extra).max(1);
                base.outer_width = current.outer_width.saturating_sub(extra).max(1);
            }
        }
        let mut mode = Mode::Detached;
        let main_width;
        if let Some(planned) = expansion(base, work_area(main)?, width) {
            if let Err(failure) = planned.apply(main) { let _ = current.apply(main); return Err(failure); }
            main_width = base.css_width(); mode = Mode::Expanded;
        } else {
            if let Some(previous) = &previous {
                if previous.mode==Mode::Expanded && !user_adjusted && current.matches(&previous.last_applied) {
                    previous.original.apply(main)?;
                }
            }
            main_width = Geometry::read(main)?.css_width();
            if let Err(failure) = self.ensure_viewer(app,main,&mut state,&target,width) {
                if !current.maximized && !current.fullscreen { let _ = current.apply(main); }
                return Err(failure);
            }
        }
        let applied = Geometry::read(main)?;
        if mode == Mode::Expanded && !user_adjusted { self.set_size_expansion(Some((original, applied))); }
        state.sequence += 1;
        state.last_target = Some(target.clone());
        state.open = Some(OpenDock { mode,target,original,last_seen:applied,last_applied:applied,
            main_width,panel_width:width,user_adjusted });
        if mode==Mode::Expanded {
            destroy_viewer(app);
        }
        let value = Self::snapshot(&state,applied);
        Self::emit(app,&value,false); Ok(value)
    }
    fn close_viewer(&self, app: &tauri::AppHandle, generation: Option<u64>) -> Result<Value, String> {
        let main = shell_window(app,"main").ok_or("MAIN_WINDOW_CLOSED")?;
        let mut state = self.state.lock().map_err(error)?;
        if generation.is_some_and(|v|v != state.viewer_generation)
            || !state.open.as_ref().is_some_and(|open|open.mode==Mode::Detached) {
            return Ok(Self::snapshot(&state,Geometry::read(&main)?));
        }
        let value = self.close_locked(app,&main,&mut state)?;
        Self::emit(app,&value,true); Ok(value)
    }
    fn snap_left_for_edge(&self, _app: &tauri::AppHandle, main: &WebviewWindow) -> Result<Value, String> {
        self.authorize(main, "main")?;
        if main.is_fullscreen().map_err(error)? {
            main.set_fullscreen(false).map_err(error)?;
        }
        if main.is_minimized().map_err(error)? {
            main.unminimize().map_err(error)?;
        }
        if main.is_maximized().map_err(error)? {
            main.unmaximize().map_err(error)?;
            let started = std::time::Instant::now();
            while started.elapsed() < Duration::from_millis(600) {
                if !main.is_maximized().unwrap_or(true) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        let work = work_area(main)?;
        let scale = main.scale_factor().map_err(error)?;
        let (left_phys, right_logical) = split_work_area_for_edge(work, scale)?;
        let before = Geometry::read(main)?;
        let frame_w = before.outer_width.saturating_sub(before.inner_width);
        let frame_h = before.outer_height.saturating_sub(before.inner_height);
        let inner_w = left_phys.width.saturating_sub(frame_w).max(1);
        let inner_h = left_phys.height.saturating_sub(frame_h).max(1);
        main.set_position(tauri::PhysicalPosition::new(left_phys.x, left_phys.y)).map_err(error)?;
        main.set_size(tauri::PhysicalSize::new(inner_w, inner_h)).map_err(error)?;
        self.set_size_expansion(None);
        Ok(right_logical)
    }
    fn geometry_changed(&self, app: &tauri::AppHandle) -> Result<(),String> {
        let main = shell_window(app,"main").ok_or("MAIN_WINDOW_CLOSED")?;
        if main.is_minimized().map_err(error)? { return Ok(()); }
        let mut state = self.state.lock().map_err(error)?;
        let current = Geometry::read(&main)?;
        if !current.maximized && !current.fullscreen && !main.is_minimized().map_err(error)? {
            if self.current_size_expansion().is_some_and(|(_, expanded)| !same_size(&expanded, f64::from(current.outer_width)/current.scale, f64::from(current.outer_height)/current.scale)) {
                self.set_size_expansion(None);
            }
        }
        let Some(mut open) = state.open.clone() else { return Ok(()); };
        if current.matches(&open.last_seen) { return Ok(()); }
        open.user_adjusted = true;
        if open.mode==Mode::Expanded {
            let available = current.css_width()-open.panel_width-GAP;
            if current.maximized || current.fullscreen || (current.scale-open.last_seen.scale).abs()>0.0001 || available+1.0<open.main_width {
                self.ensure_viewer(app,&main,&mut state,&open.target,open.panel_width)?;
                open.mode=Mode::Detached; open.main_width=current.css_width();
            } else { open.main_width=available; }
        } else { open.main_width=current.css_width(); }
        open.last_seen=current; state.open=Some(open); state.sequence+=1;
        Self::emit(app,&Self::snapshot(&state,current),false); Ok(())
    }
    fn schedule_geometry(app: tauri::AppHandle) {
        let dock=app.state::<BrowserDock>();
        dock.geometry_generation.fetch_add(1,Ordering::AcqRel);
        if dock.geometry_worker.swap(true,Ordering::AcqRel) { return; }
        drop(dock);
        std::thread::spawn(move || {
            loop {
                let before=app.state::<BrowserDock>().geometry_generation.load(Ordering::Acquire);
                std::thread::sleep(Duration::from_millis(50));
                let dock=app.state::<BrowserDock>();
                let _=dock.geometry_changed(&app);
                if before==dock.geometry_generation.load(Ordering::Acquire) {
                    dock.geometry_worker.store(false,Ordering::Release);
                    if before!=dock.geometry_generation.load(Ordering::Acquire)
                        && !dock.geometry_worker.swap(true,Ordering::AcqRel) { continue; }
                    break;
                }
            }
        });
    }
}
pub fn bridge_script(label: &str) -> String {
    include_str!("../browser-dock-bridge.js").replace("__CROSSNODE_WINDOW_LABEL__",&json!(label).to_string())
}
pub fn watch_main(window: &WebviewWindow) {
    let handle=window.app_handle().clone();
    window.on_window_event(move |event| {
        if matches!(event,tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged {..}) {
            BrowserDock::schedule_geometry(handle.clone());
        }
    });
}
pub fn close_for_main(app: &tauri::AppHandle) {
    let Some(dock) = app.try_state::<BrowserDock>() else { return; };
    if let Ok(mut state)=dock.state.lock() { state.open=None; }
    destroy_viewer(app);
}

/// Called by the shutdown worker, before the dock state is released. A temporary
/// browser expansion is not the user's preferred size for the next launch.
fn same_size(geometry: &Geometry, width: f64, height: f64) -> bool {
    (f64::from(geometry.outer_width)/geometry.scale - width).abs() <= 1.0/geometry.scale
        && (f64::from(geometry.outer_height)/geometry.scale - height).abs() <= 1.0/geometry.scale
}
fn preferred_size(expansion: Option<(Geometry, Geometry)>, normal: crate::window_state::SavedSize) -> Option<(f64, f64)> {
    let (original, expanded) = expansion?;
    same_size(&expanded, normal.width, normal.height).then_some((
        f64::from(original.outer_width)/original.scale, f64::from(original.outer_height)/original.scale,
    ))
}
pub fn size_before_expansion(app: &tauri::AppHandle, normal: crate::window_state::SavedSize) -> Option<(f64, f64)> {
    let dock = app.try_state::<BrowserDock>()?;
    // Win32's normal size remains available after maximize/minimize, even when
    // the browser has detached. A real resize does not match the temporary size.
    preferred_size(dock.current_size_expansion(), normal)
}

/// Uses the isolated --smoke Host, never the user's running workspace or targets.
/// It checks actual Win32/WebView2 bounds and DOM delivery in addition to unit math.
pub fn smoke(app: &tauri::AppHandle) -> Result<Value,String> {
    use std::time::Instant;
    fn until(mut predicate: impl FnMut()->bool) -> bool {
        let started=Instant::now();
        while started.elapsed()<Duration::from_secs(5) {
            if predicate() { return true; }
            std::thread::sleep(Duration::from_millis(40));
        }
        false
    }
    let main=shell_window(app,"main").ok_or("MAIN_WINDOW_CLOSED")?;
    let dock=app.state::<BrowserDock>();
    let original=Geometry::read(&main)?;
    let work=work_area(&main)?;
    let target_a=json!({"project_id":"native-dock-smoke","kind":"conversation","id":"smoke-a"});
    let target_b=json!({"project_id":"native-dock-smoke","kind":"conversation","id":"smoke-b"});
    let checked=(|| {
        let mut small=original;
        small.inner_width=(780.0*original.scale).round() as u32;
        small.outer_width=small.inner_width+original.outer_width.saturating_sub(original.inner_width);
        small.x=work.x+((20.0*original.scale).round() as i32);
        small.y=work.y+((20.0*original.scale).round() as i32);
        small.apply(&main)?;
        let base=Geometry::read(&main)?;
        let possible=expansion(base,work,480.0).is_some();
        let opened=dock.set(app,&main,json!({"open":true,"width":480,"target":target_a}))?;
        let first=Geometry::read(&main)?;
        let preserved=(opened["main_width"].as_f64().unwrap_or(0.0)-base.css_width()).abs()<1.0;
        let expanded=opened["mode"]=="expanded" && first.inner_width==base.inner_width+((492.0*base.scale).round() as u32);
        dock.set(app,&main,json!({"open":true,"width":480,"target":target_b}))?;
        let no_accumulation=Geometry::read(&main)?.inner_width==first.inner_width;
        let stale=dock.set(app,&main,json!({"open":false,"target":target_a}))?;
        let stale_close_ignored=stale["mode"]!="closed" && stale["target"]["id"]=="smoke-b";
        dock.set(app,&main,json!({"open":false,"target":target_b}))?;
        let restored=Geometry::read(&main)?.matches(&base);
        let mut user_geometry_preserved=true;
        if possible {
            dock.set(app,&main,json!({"open":true,"width":480,"target":target_a}))?;
            let mut user=Geometry::read(&main)?; user.x+=3; user.y+=3;
            user.apply(&main)?;
            dock.set(app,&main,json!({"open":false,"target":target_a}))?;
            user_geometry_preserved=Geometry::read(&main)?.matches(&user);
        }
        base.apply(&main)?;
        main.maximize().map_err(error)?;
        if !until(||main.is_maximized().unwrap_or(false)) { return Err("SMOKE_MAXIMIZE_TIMEOUT".into()); }
        let detached=dock.set(app,&main,json!({"open":true,"width":480,"target":target_a}))?;
        let viewer=shell_window(app,VIEWER).ok_or("SMOKE_VIEWER_MISSING")?;
        // Creation can return while the viewer is still on about:blank.
        let viewer_same_origin=until(|| viewer.url().is_ok_and(|url| url.origin()==dock.owner_url.origin()));
        let maximize_preserved=main.is_maximized().map_err(error)?;
        dock.set(app,&main,json!({"open":true,"width":480,"target":target_b}))?;
        let viewer_target_switched=until(||viewer.url().ok().and_then(|u|u.fragment().map(str::to_owned)).is_some_and(|v|v.ends_with("/smoke-b")));
        dock.smoke_listener_ready.store(false,Ordering::Release);
        dock.smoke_closed_received.store(false,Ordering::Release);
        main.eval("(async()=>{const invoke=window.__TAURI_INTERNALS__.invoke; const bridge=window.crossnodeDesktop; const existing=await bridge.getBrowserDock(); if(existing.mode!=='detached'||existing.target?.id!=='smoke-b')return; const result=await bridge.setBrowserDock({open:true,width:480,target:existing.target}); if(result.mode!=='detached')return; window.addEventListener('crossnode:browser-dock-closed',event=>{if(event.detail.reason==='viewer_closed'&&event.detail.mode==='closed'&&event.detail.target?.id==='smoke-b')void invoke('ack_browser_dock_smoke',{phase:'closed'});},{once:true}); await invoke('ack_browser_dock_smoke',{phase:'ready'});})()").map_err(error)?;
        if !until(||dock.smoke_listener_ready.load(Ordering::Acquire)) { return Err("SMOKE_DOM_LISTENER_READY_TIMEOUT".into()); }
        viewer.eval("void window.crossnodeDesktop.closeBrowserViewer()").map_err(error)?;
        let dom_close_event=until(||dock.smoke_closed_received.load(Ordering::Acquire));
        let viewer_closed=until(||shell_window(app,VIEWER).is_none());
        let value={ let state=dock.state.lock().map_err(error)?; BrowserDock::snapshot(&state,Geometry::read(&main)?) };
        let passed=preserved && (!possible || expanded) && no_accumulation && stale_close_ignored && restored
            && user_geometry_preserved && detached["mode"]=="detached" && viewer_same_origin
            && maximize_preserved && viewer_target_switched && value["mode"]=="closed" && dom_close_event && viewer_closed;
        Ok(json!({"passed":passed,"expansion_possible_on_monitor":possible,"expanded":expanded,
            "main_width_preserved":preserved,"target_switch_not_cumulative":no_accumulation,
            "stale_close_ignored":stale_close_ignored,"close_restored_geometry":restored,
            "user_geometry_preserved":user_geometry_preserved,"maximized_uses_detached":detached["mode"]=="detached",
            "maximized_preserved":maximize_preserved,"viewer_same_origin":viewer_same_origin,
            "viewer_target_switched":viewer_target_switched,"viewer_closed":viewer_closed,"dom_close_event":dom_close_event}))
    })();
    let _=dock.set(app,&main,json!({"open":false}));
    let _=main.unmaximize();
    let _=until(||!main.is_maximized().unwrap_or(true));
    let _=original.apply(&main);
    checked
}
#[tauri::command]
pub async fn ack_browser_dock_smoke(app: tauri::AppHandle, webview: tauri::Webview, phase: String) -> Result<(),String> {
    let window=owner_shell(&app,&webview,"main")?;
    let dock=app.state::<BrowserDock>();
    dock.authorize(&window,"main")?;
    if !dock.smoke_mode { return Err("DESKTOP_BROWSER_SCOPE_DENIED".into()); }
    match phase.as_str() {
        "ready" => dock.smoke_listener_ready.store(true,Ordering::Release),
        "closed" => dock.smoke_closed_received.store(true,Ordering::Release),
        _ => return Err("INVALID_SMOKE_PHASE".into()),
    }
    Ok(())
}
#[tauri::command]
pub async fn set_browser_dock(app: tauri::AppHandle, webview: tauri::Webview, request: Value) -> Result<Value,String> {
    let window=owner_shell(&app,&webview,"main")?;
    tauri::async_runtime::spawn_blocking(move || app.state::<BrowserDock>().set(&app,&window,request)).await.map_err(error)?
}
#[tauri::command]
pub async fn get_browser_dock(app: tauri::AppHandle, webview: tauri::Webview) -> Result<Value,String> {
    let window=owner_shell(&app,&webview,"main")?;
    tauri::async_runtime::spawn_blocking(move || {
        let dock=app.state::<BrowserDock>(); dock.authorize(&window,"main")?;
        let current=Geometry::read(&window)?;
        let state=dock.state.lock().map_err(error)?;
        Ok(BrowserDock::snapshot(&state,current))
    }).await.map_err(error)?
}
#[tauri::command]
pub async fn close_browser_viewer(app: tauri::AppHandle, webview: tauri::Webview) -> Result<Value,String> {
    let window=owner_shell(&app,&webview,VIEWER)?;
    app.state::<BrowserDock>().authorize(&window,VIEWER)?;
    tauri::async_runtime::spawn_blocking(move || app.state::<BrowserDock>().close_viewer(&app,None)).await.map_err(error)?
}
#[tauri::command]
pub async fn desktop_snap_left_for_edge(app: tauri::AppHandle, webview: tauri::Webview) -> Result<Value,String> {
    let window=owner_shell(&app,&webview,"main")?;
    tauri::async_runtime::spawn_blocking(move || app.state::<BrowserDock>().snap_left_for_edge(&app,&window)).await.map_err(error)?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn base() -> Geometry { Geometry{x:200,y:100,inner_width:1200,inner_height:800,outer_width:1216,outer_height:839,scale:1.0,maximized:false,fullscreen:false} }
    fn work() -> WorkArea { WorkArea{x:0,y:0,width:1920,height:1040} }
    #[test] fn expands_without_changing_chat_width() { let b=base(); let p=expansion(b,work(),480.0).unwrap(); assert_eq!(p.inner_width-b.inner_width,492); assert_eq!(p.inner_height,b.inner_height); assert_eq!(p.x,200); }
    #[test] fn shifts_left_only_as_needed() { let mut b=base(); b.x=600; let p=expansion(b,work(),480.0).unwrap(); assert_eq!(p.x,212); assert_eq!(p.x+p.outer_width as i32,1920); }
    #[test] fn too_small_monitor_detaches() { let mut b=base(); b.inner_width=1500;b.outer_width=1516; assert!(expansion(b,work(),480.0).is_none()); }
    #[test] fn maximized_and_fullscreen_detach() { let mut b=base();b.maximized=true;assert!(expansion(b,work(),480.0).is_none());b.maximized=false;b.fullscreen=true;assert!(expansion(b,work(),480.0).is_none()); }
    #[test] fn mixed_dpi_and_negative_monitor_coordinates() { let mut b=base();b.x=-1800;b.scale=1.5; let w=WorkArea{x:-2560,y:0,width:2560,height:1440};let p=expansion(b,w,480.0).unwrap();assert_eq!(p.inner_width,1938);assert!(p.x>=w.x);assert!(p.x+p.outer_width as i32<=0);assert_eq!(p.css_width()-b.css_width(),492.0); }
    #[test] fn geometry_comparison_detects_user_move_resize_and_dpi() { let b=base();assert!(b.matches(&b));let mut p=b;p.x+=20;assert!(!b.matches(&p));p=b;p.inner_width+=20;assert!(!b.matches(&p));p=b;p.scale=1.25;assert!(!b.matches(&p)); }
    #[test] fn restored_size_excludes_expansion_even_after_maximize_or_detach() {
        let original=base();let expanded=expansion(original,work(),480.0).unwrap();
        for maximized in [false,true] {
            let normal=crate::window_state::SavedSize{width:f64::from(expanded.outer_width),height:f64::from(expanded.outer_height),maximized,theme:None};
            assert_eq!(preferred_size(Some((original,expanded)),normal),Some((1216.0,839.0)));
            assert_eq!(preferred_size(Some((original,expanded)),crate::window_state::SavedSize{width:normal.width-40.0,..normal}),None);
        }
    }
    #[test] fn target_route_encodes_path_segments() { let t=Target::parse(&json!({"project_id":"a/b","kind":"conversation","id":"x#y ?"})).unwrap();assert_eq!(t.fragment(),"/browser-dock/a%2Fb/conversation/x%23y%20%3F"); }
    #[test] fn rejects_wrong_target_kinds() { assert!(Target::parse(&json!({"project_id":"a","kind":"external","id":"b"})).is_err()); }
    #[test] fn size_expansion_read_does_not_block_on_dock_state_lock() {
        let dock=BrowserDock::new(tauri::Url::parse("http://127.0.0.1:41234/").unwrap(),PathBuf::from("unused"),false);
        let original=base(); let expanded=expansion(original,work(),480.0).unwrap();
        dock.set_size_expansion(Some((original,expanded)));
        let _state_guard=dock.state.lock().unwrap();
        assert_eq!(dock.current_size_expansion(),Some((original,expanded)));
    }
    #[test] fn snaps_left_and_returns_logical_right_half_at_1x_and_hidpi() {
        let (left_1x, right_1x) = split_work_area_for_edge(work(), 1.0).unwrap();
        assert_eq!((left_1x.x, left_1x.y, left_1x.width, left_1x.height), (0, 0, 960, 1040));
        assert_eq!(right_1x, json!({"left": 960, "top": 0, "width": 960, "height": 1040}));

        let hidpi = WorkArea { x: 0, y: 0, width: 2560, height: 1440 };
        let (left_hi, right_hi) = split_work_area_for_edge(hidpi, 1.25).unwrap();
        assert_eq!((left_hi.x, left_hi.y, left_hi.width, left_hi.height), (0, 0, 1280, 1440));
        assert_eq!(right_hi, json!({"left": 1024, "top": 0, "width": 1024, "height": 1152}));
    }
    #[test] fn snaps_left_handles_negative_multi_monitor_coordinates() {
        let secondary = WorkArea { x: -2560, y: -120, width: 2560, height: 1440 };
        let (left_phys, right_logical) = split_work_area_for_edge(secondary, 1.0).unwrap();
        assert_eq!((left_phys.x, left_phys.y, left_phys.width, left_phys.height), (-2560, -120, 1280, 1440));
        assert_eq!(right_logical, json!({"left": -1280, "top": -120, "width": 1280, "height": 1440}));
    }
}
