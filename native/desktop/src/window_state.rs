use std::{fs, path::Path};
use tauri::WebviewWindow;
#[cfg(windows)]
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowPlacement, SWP_NOACTIVATE, SWP_NOZORDER, SetWindowPos, WINDOWPLACEMENT,
};

pub const DARK_BG: tauri::window::Color = tauri::window::Color(10, 10, 10, 255);
pub const LIGHT_BG: tauri::window::Color = tauri::window::Color(240, 238, 230, 255);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SavedTheme {
    Dark,
    Light,
}

impl SavedTheme {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Dark => "dark",
            Self::Light => "light",
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "dark" => Some(Self::Dark),
            "light" => Some(Self::Light),
            _ => None,
        }
    }

    pub fn from_tauri(theme: tauri::Theme) -> Self {
        match theme {
            tauri::Theme::Light => Self::Light,
            _ => Self::Dark,
        }
    }

    pub fn to_tauri(self) -> tauri::Theme {
        match self {
            Self::Dark => tauri::Theme::Dark,
            Self::Light => tauri::Theme::Light,
        }
    }
}

pub fn background_color_for_theme(theme: tauri::Theme) -> tauri::window::Color {
    match theme {
        tauri::Theme::Light => LIGHT_BG,
        _ => DARK_BG,
    }
}

#[cfg(windows)]
fn system_background_color() -> tauri::window::Color {
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW};
    use windows::core::w;

    let mut value: u32 = 0;
    let mut size: u32 = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            w!(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"),
            w!("AppsUseLightTheme"),
            RRF_RT_REG_DWORD,
            None,
            Some((&mut value as *mut u32).cast::<core::ffi::c_void>()),
            Some(&mut size),
        )
    };
    if status == ERROR_SUCCESS && value == 1 {
        LIGHT_BG
    } else {
        DARK_BG
    }
}

#[cfg(not(windows))]
fn system_background_color() -> tauri::window::Color {
    DARK_BG
}

pub fn initial_background_color(saved: Option<SavedSize>) -> tauri::window::Color {
    match saved.and_then(|s| s.theme) {
        Some(theme) => background_color_for_theme(theme.to_tauri()),
        None => system_background_color(),
    }
}

/// Outer dimensions in logical pixels, including the title bar and frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SavedSize {
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
    pub theme: Option<SavedTheme>,
}

pub fn load(file: &Path) -> Option<SavedSize> {
    let value: serde_json::Value = serde_json::from_slice(&fs::read(file).ok()?).ok()?;
    let size = SavedSize {
        width: value["width"].as_f64()?,
        height: value["height"].as_f64()?,
        maximized: value["maximized"].as_bool()?,
        theme: value["theme"].as_str().and_then(SavedTheme::from_str),
    };
    (size.width.is_finite() && size.height.is_finite() && size.width > 0.0 && size.height > 0.0).then_some(size)
}

#[cfg(windows)]
pub fn capture(window: &WebviewWindow, last_maximized: bool) -> Result<SavedSize, Box<dyn std::error::Error>> {
    // Win32 retains normal bounds while maximized/minimized, so neither the
    // taskbar's minimized rectangle nor maximized bounds overwrite restore size.
    let mut placement = WINDOWPLACEMENT { length: std::mem::size_of::<WINDOWPLACEMENT>() as u32, ..Default::default() };
    unsafe { GetWindowPlacement(windows::Win32::Foundation::HWND(window.hwnd()?.0), &mut placement)?; }
    let rect = placement.rcNormalPosition;
    let scale = window.scale_factor()?;
    let (width, height) = (
        f64::from(rect.right - rect.left) / scale,
        f64::from(rect.bottom - rect.top) / scale,
    );
    Ok(SavedSize {
        width,
        height,
        maximized: if window.is_minimized()? { last_maximized } else { window.is_maximized()? },
        theme: window.theme().ok().map(SavedTheme::from_tauri),
    })
}

#[cfg(target_os = "macos")]
pub fn capture(window: &WebviewWindow, last_maximized: bool) -> Result<SavedSize, Box<dyn std::error::Error>> {
    if window.is_minimized()? || window.is_maximized()? || window.is_fullscreen()? {
        return Err("Use the last normal window size while minimized, zoomed or fullscreen".into());
    }
    let dimensions = window.outer_size()?;
    let scale = window.scale_factor()?;
    Ok(SavedSize {
        width: f64::from(dimensions.width) / scale,
        height: f64::from(dimensions.height) / scale,
        maximized: last_maximized,
        theme: window.theme().ok().map(SavedTheme::from_tauri),
    })
}

pub fn save(file: &Path, size: SavedSize) -> std::io::Result<()> {
    if let Some(parent) = file.parent() { fs::create_dir_all(parent)?; }
    let temporary = file.with_extension(format!("{}.tmp", std::process::id()));
    let mut payload = serde_json::json!({
        "width": size.width,
        "height": size.height,
        "maximized": size.maximized,
    });
    if let Some(theme) = size.theme {
        payload["theme"] = serde_json::Value::String(theme.as_str().to_string());
    }
    fs::write(&temporary, payload.to_string())?;
    fs::rename(temporary, file)
}

fn inner_dimensions(work: (u32, u32), frame: (u32, u32), scale: f64, saved: Option<SavedSize>) -> (u32, u32) {
    let outer = saved.map(|size| (size.width * scale, size.height * scale))
        .unwrap_or((f64::from(work.0) * 0.89, f64::from(work.1) * 0.89));
    (
        (outer.0.round() as u32).min(work.0).saturating_sub(frame.0).max(1),
        (outer.1.round() as u32).min(work.1).saturating_sub(frame.1).max(1),
    )
}

/// Both startup and browser dock restoration have physical outer bounds. Asking
/// Tao to convert a client size adds a native caption to our custom frame.
#[cfg(windows)]
pub fn apply_outer_bounds(window: &WebviewWindow, x: i32, y: i32, width: u32, height: u32) -> bool {
    let Ok(hwnd) = window.hwnd() else { return false };
    unsafe {
        SetWindowPos(
            hwnd, None, x, y, width as i32, height as i32,
            SWP_NOZORDER | SWP_NOACTIVATE,
        )
    }.is_ok()
}

pub fn place(window: &WebviewWindow, monitor: Option<&tauri::Monitor>, saved: Option<SavedSize>) -> tauri::Result<()> {
    let Some(monitor) = monitor else { return window.center(); };
    let work = monitor.work_area();
    // Apply the destination display's DPI before measuring its native frame.
    window.set_position(tauri::PhysicalPosition::new(work.position.x, work.position.y))?;
    let scale = window.scale_factor()?;
    let outer = window.outer_size()?;
    let inner = window.inner_size()?;
    let frame = (
        outer.width.saturating_sub(inner.width),
        outer.height.saturating_sub(inner.height),
    );
    let (width, height) = inner_dimensions((work.size.width, work.size.height), frame, scale, saved);
    window.set_min_size(Some(tauri::PhysicalSize::new(
        ((780.0 * scale).round() as u32).min(width),
        ((640.0 * scale).round() as u32).min(height),
    )))?;
    #[cfg(windows)]
    {
        // Set outer bounds directly so custom WM_NCCALCSIZE frames (zero top caption)
        // never suffer +caption height drift from Tao's AdjustWindowRectExForDpi call.
        let target_outer_w = width.saturating_add(frame.0).min(work.size.width).max(1);
        let target_outer_h = height.saturating_add(frame.1).min(work.size.height).max(1);
        let x = work.position.x + (work.size.width.saturating_sub(target_outer_w) / 2) as i32;
        let y = work.position.y + (work.size.height.saturating_sub(target_outer_h) / 2) as i32;
        if apply_outer_bounds(window, x, y, target_outer_w, target_outer_h) {
            return Ok(());
        }
    }
    window.set_size(tauri::PhysicalSize::new(width, height))?;
    let outer = window.outer_size()?;
    window.set_position(tauri::PhysicalPosition::new(
        work.position.x + (work.size.width.saturating_sub(outer.width) / 2) as i32,
        work.position.y + (work.size.height.saturating_sub(outer.height) / 2) as i32,
    ))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn first_launch_matches_reference_proportions() {
        assert_eq!(inner_dimensions((1920, 1032), (16, 39), 1.0, None), (1693, 879));
        assert_eq!(inner_dimensions((1920, 1032), (16, 39), 1.5, None), (1693, 879));
    }
    #[test]
    fn restored_size_tracks_dpi_and_fits_smaller_displays() {
        let saved = Some(SavedSize { width: 1400.0, height: 850.0, maximized: false, theme: None });
        assert_eq!(inner_dimensions((2560, 1400), (20, 49), 1.25, saved), (1730, 1014));
        assert_eq!(inner_dimensions((1280, 720), (16, 39), 1.25, saved), (1264, 681));
    }
    #[test]
    fn settings_round_trip_and_invalid_preferences_use_default() {
        let directory = std::env::temp_dir().join(format!("crossnode-window-state-{}", uuid::Uuid::new_v4()));
        let file = directory.join("window-state.json");
        assert_eq!(load(&file), None);
        let size = SavedSize { width: 1368.0, height: 736.0, maximized: true, theme: None };
        save(&file, size).unwrap(); assert_eq!(load(&file), Some(size));
        save(&file, SavedSize { maximized:false, ..size }).unwrap();
        assert!(!load(&file).unwrap().maximized);
        fs::write(&file, r#"{"width":0,"height":900,"maximized":false}"#).unwrap(); assert_eq!(load(&file), None);
        fs::write(&file, "incomplete").unwrap(); assert_eq!(load(&file), None);
        fs::remove_file(file).unwrap(); fs::remove_dir(directory).unwrap();
    }
    #[test]
    fn legacy_json_without_theme_loads_with_none() {
        let directory = std::env::temp_dir().join(format!("crossnode-window-state-legacy-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let file = directory.join("window-state.json");
        fs::write(&file, r#"{"width":1368.0,"height":736.0,"maximized":false}"#).unwrap();
        assert_eq!(
            load(&file),
            Some(SavedSize { width: 1368.0, height: 736.0, maximized: false, theme: None })
        );
        fs::remove_file(file).unwrap();
        fs::remove_dir(directory).unwrap();
    }
    #[test]
    fn theme_round_trip_persists_dark_and_light() {
        let directory = std::env::temp_dir().join(format!("crossnode-window-state-theme-{}", uuid::Uuid::new_v4()));
        let file = directory.join("window-state.json");
        for theme in [SavedTheme::Dark, SavedTheme::Light] {
            let size = SavedSize { width: 1280.0, height: 800.0, maximized: false, theme: Some(theme) };
            save(&file, size).unwrap();
            assert_eq!(load(&file), Some(size));
            assert_eq!(SavedTheme::from_tauri(theme.to_tauri()), theme);
            assert_eq!(SavedTheme::from_str(theme.as_str()), Some(theme));
        }
        assert_eq!(SavedTheme::from_str("unknown"), None);
        fs::remove_file(file).unwrap();
        fs::remove_dir(directory).unwrap();
    }
    #[test]
    fn background_color_matches_theme_and_saved_preference() {
        assert_eq!(background_color_for_theme(tauri::Theme::Dark), DARK_BG);
        assert_eq!(background_color_for_theme(tauri::Theme::Light), LIGHT_BG);
        let dark_saved = SavedSize { width: 1200.0, height: 800.0, maximized: false, theme: Some(SavedTheme::Dark) };
        let light_saved = SavedSize { width: 1200.0, height: 800.0, maximized: false, theme: Some(SavedTheme::Light) };
        assert_eq!(initial_background_color(Some(dark_saved)), DARK_BG);
        assert_eq!(initial_background_color(Some(light_saved)), LIGHT_BG);
    }
}
