//! Windows taskbar "thumbnail toolbar": Previous / Play-Pause / Next buttons under
//! the window preview that appears when the pointer rests on Melo's taskbar icon.
//!
//! The platform-independent part (button ids, tooltips, the icon pixels) lives at
//! the top and is unit-tested everywhere. The Windows part (`win`) talks to the
//! shell's ITaskbarList3 through a hand-written vtable and listens for the button
//! clicks in a window subclass on the main window's own thread.

pub const ID_PREV: u32 = 100;
pub const ID_TOGGLE: u32 = 101;
pub const ID_NEXT: u32 = 102;

/// What a click on a thumbnail button means, as the name sent to the web view.
pub fn command_for(id: u32) -> Option<&'static str> {
    match id {
        ID_PREV => Some("prev"),
        ID_TOGGLE => Some("toggle"),
        ID_NEXT => Some("next"),
        _ => None,
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Glyph { Prev, Play, Pause, Next }

/// Glyph size in pixels. The shell scales it to the button (16 px at 100 % DPI).
pub const ICON_PX: usize = 32;

/// Inside the triangle a, b, c? (Either winding.)
fn in_triangle(p: (f32, f32), a: (f32, f32), b: (f32, f32), c: (f32, f32)) -> bool {
    let s = |p1: (f32, f32), p2: (f32, f32), p3: (f32, f32)| (p1.0 - p3.0) * (p2.1 - p3.1) - (p2.0 - p3.0) * (p1.1 - p3.1);
    let (d1, d2, d3) = (s(p, a, b), s(p, b, c), s(p, c, a));
    let neg = d1 < 0.0 || d2 < 0.0 || d3 < 0.0;
    let pos = d1 > 0.0 || d2 > 0.0 || d3 > 0.0;
    !(neg && pos)
}

fn in_rect(p: (f32, f32), x0: f32, y0: f32, x1: f32, y1: f32) -> bool {
    p.0 >= x0 && p.0 <= x1 && p.1 >= y0 && p.1 <= y1
}

fn covered(g: Glyph, p: (f32, f32)) -> bool {
    match g {
        Glyph::Play => in_triangle(p, (0.30, 0.20), (0.30, 0.80), (0.78, 0.50)),
        Glyph::Pause => in_rect(p, 0.27, 0.22, 0.43, 0.78) || in_rect(p, 0.57, 0.22, 0.73, 0.78),
        Glyph::Prev => in_rect(p, 0.20, 0.25, 0.30, 0.75) || in_triangle(p, (0.80, 0.25), (0.80, 0.75), (0.35, 0.50)),
        Glyph::Next => in_rect(p, 0.70, 0.25, 0.80, 0.75) || in_triangle(p, (0.20, 0.25), (0.20, 0.75), (0.65, 0.50)),
    }
}

/// Glyph colour: white on a dark taskbar, near-black on a light one.
pub const GLYPH_ON_DARK: u8 = 255;
pub const GLYPH_ON_LIGHT: u8 = 32;

pub fn glyph_tone(light_theme: bool) -> u8 {
    if light_theme { GLYPH_ON_LIGHT } else { GLYPH_ON_DARK }
}

/// White glyph on a transparent background, premultiplied BGRA (0xAARRGGBB per
/// pixel, which is how a 32-bit Windows icon bitmap stores it), anti-aliased by
/// 4x4 supersampling.
pub fn glyph_pixels(g: Glyph) -> Vec<u32> {
    glyph_pixels_tone(g, GLYPH_ON_DARK)
}

/// The same glyph in a grey level `tone` (255 = white), premultiplied.
pub fn glyph_pixels_tone(g: Glyph, tone: u8) -> Vec<u32> {
    const SS: usize = 4;
    let mut out = vec![0u32; ICON_PX * ICON_PX];
    for y in 0..ICON_PX {
        for x in 0..ICON_PX {
            let mut hit = 0;
            for sy in 0..SS {
                for sx in 0..SS {
                    let p = ((x as f32 + (sx as f32 + 0.5) / SS as f32) / ICON_PX as f32, (y as f32 + (sy as f32 + 0.5) / SS as f32) / ICON_PX as f32);
                    if covered(g, p) { hit += 1; }
                }
            }
            let a = (hit * 255 / (SS * SS)) as u32;
            // Premultiplied: each colour channel is the grey level scaled by the alpha.
            let c = a * tone as u32 / 255;
            out[y * ICON_PX + x] = (a << 24) | (c << 16) | (c << 8) | c;
        }
    }
    out
}

#[cfg(windows)]
pub mod win {
    use super::*;
    use std::collections::HashSet;
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;
    use tauri::{AppHandle, Emitter};
    use windows_sys::core::GUID;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{CreateBitmap, CreateDIBSection, DeleteObject, BITMAPINFO, BITMAPINFOHEADER};
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    use windows_sys::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass, THBF_ENABLED, THBN_CLICKED, THB_FLAGS, THB_ICON, THB_TOOLTIP, THUMBBUTTON};
    use windows_sys::Win32::UI::WindowsAndMessaging::{CreateIconIndirect, DestroyIcon, PostMessageW, RegisterWindowMessageW, HICON, ICONINFO, WM_COMMAND, WM_NCDESTROY, WM_SETTINGCHANGE, WM_THEMECHANGED};

    const SUBCLASS_ID: usize = 0x5442_4152; // "TBAR"
    /// Private message: the play state changed, refresh the middle button.
    const WM_TB_REFRESH: u32 = 0x8000 + 0x4D1; // WM_APP + n

    // CLSID_TaskbarList {56FDF344-FD6D-11d0-958A-006097C9A090}
    const CLSID_TASKBAR_LIST: GUID = GUID { data1: 0x56FD_F344, data2: 0xFD6D, data3: 0x11D0, data4: [0x95, 0x8A, 0x00, 0x60, 0x97, 0xC9, 0xA0, 0x90] };
    // IID_ITaskbarList3 {EA1AFB91-9E28-4B86-90E9-9E9F8A5EEFAF}
    const IID_ITASKBAR_LIST3: GUID = GUID { data1: 0xEA1A_FB91, data2: 0x9E28, data3: 0x4B86, data4: [0x90, 0xE9, 0x9E, 0x9F, 0x8A, 0x5E, 0xEF, 0xAF] };

    /// ITaskbarList3's vtable, in declaration order (IUnknown, ITaskbarList,
    /// ITaskbarList2, ITaskbarList3). Only the entries used here are typed.
    #[repr(C)]
    struct TaskbarList3Vtbl {
        query_interface: usize,
        add_ref: usize,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
        hr_init: unsafe extern "system" fn(*mut c_void) -> i32,
        add_tab: usize,
        delete_tab: usize,
        activate_tab: usize,
        set_active_alt: usize,
        mark_fullscreen_window: usize,
        set_progress_value: usize,
        set_progress_state: usize,
        register_tab: usize,
        unregister_tab: usize,
        set_tab_order: usize,
        set_tab_active: usize,
        thumb_bar_add_buttons: unsafe extern "system" fn(*mut c_void, HWND, u32, *const THUMBBUTTON) -> i32,
        thumb_bar_update_buttons: unsafe extern "system" fn(*mut c_void, HWND, u32, *const THUMBBUTTON) -> i32,
        thumb_bar_set_image_list: usize,
        set_overlay_icon: usize,
        set_thumbnail_tooltip: usize,
        set_thumbnail_clip: usize,
    }
    #[repr(C)]
    struct TaskbarList3 { vtbl: *const TaskbarList3Vtbl }

    /// The play state the shell should show (written from any thread).
    static PLAYING: AtomicBool = AtomicBool::new(false);
    static INSTALLED: Mutex<Option<HashSet<usize>>> = Mutex::new(None);

    struct Icons { prev: HICON, play: HICON, pause: HICON, next: HICON }

    struct State {
        app: AppHandle,
        created_msg: u32,
        list: *mut TaskbarList3,
        added: bool,
        icons: Option<Icons>,
        /// The theme the icons were drawn for.
        light: bool,
    }

    /// True when Windows uses the light theme for the taskbar and its previews
    /// (HKCU\\...\\Themes\\Personalize\\SystemUsesLightTheme = 1).
    fn taskbar_is_light() -> bool {
        let sub = wide("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize");
        let name = wide("SystemUsesLightTheme");
        let mut data: u32 = 0;
        let mut len: u32 = 4;
        let rc = unsafe { RegGetValueW(HKEY_CURRENT_USER, sub.as_ptr(), name.as_ptr(), RRF_RT_REG_DWORD, null_mut(), &mut data as *mut u32 as *mut c_void, &mut len) };
        rc == 0 && data == 1
    }

    fn wide(s: &str) -> [u16; 260] {
        let mut out = [0u16; 260];
        for (i, c) in s.encode_utf16().take(259).enumerate() { out[i] = c; }
        out
    }

    /// A 32-bit icon from premultiplied BGRA pixels; null on failure.
    unsafe fn make_icon(pixels: &[u32]) -> HICON {
        let n = ICON_PX as i32;
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: n, biHeight: -n, biPlanes: 1, biBitCount: 32, biCompression: 0, biSizeImage: 0, biXPelsPerMeter: 0, biYPelsPerMeter: 0, biClrUsed: 0, biClrImportant: 0 },
            bmiColors: [unsafe { std::mem::zeroed() }],
        };
        let mut bits: *mut c_void = null_mut();
        let color = CreateDIBSection(null_mut(), &bmi, 0, &mut bits, null_mut(), 0);
        if color.is_null() || bits.is_null() { return null_mut(); }
        std::ptr::copy_nonoverlapping(pixels.as_ptr(), bits as *mut u32, pixels.len());
        let mask = CreateBitmap(n, n, 1, 1, null());
        let info = ICONINFO { fIcon: 1, xHotspot: 0, yHotspot: 0, hbmMask: mask, hbmColor: color };
        let icon = CreateIconIndirect(&info);
        DeleteObject(color as _);
        if !mask.is_null() { DeleteObject(mask as _); }
        icon
    }

    unsafe fn make_icons(light: bool) -> Option<Icons> {
        let tone = glyph_tone(light);
        let icons = Icons {
            prev: make_icon(&glyph_pixels_tone(Glyph::Prev, tone)),
            play: make_icon(&glyph_pixels_tone(Glyph::Play, tone)),
            pause: make_icon(&glyph_pixels_tone(Glyph::Pause, tone)),
            next: make_icon(&glyph_pixels_tone(Glyph::Next, tone)),
        };
        if icons.prev.is_null() || icons.play.is_null() || icons.pause.is_null() || icons.next.is_null() {
            for h in [icons.prev, icons.play, icons.pause, icons.next] { if !h.is_null() { DestroyIcon(h); } }
            return None;
        }
        Some(icons)
    }

    fn button(id: u32, icon: HICON, tip: &str) -> THUMBBUTTON {
        THUMBBUTTON { dwMask: THB_ICON | THB_TOOLTIP | THB_FLAGS, iId: id, iBitmap: 0, hIcon: icon, szTip: wide(tip), dwFlags: THBF_ENABLED }
    }

    fn toggle_button(icons: &Icons) -> THUMBBUTTON {
        if PLAYING.load(Ordering::Relaxed) { button(ID_TOGGLE, icons.pause, "Pause") } else { button(ID_TOGGLE, icons.play, "Play") }
    }

    /// Creates the taskbar object and adds the three buttons (once per taskbar button).
    unsafe fn ensure_buttons(hwnd: HWND, st: &mut State) {
        if st.added { return; }
        if st.icons.is_none() { st.light = taskbar_is_light(); st.icons = make_icons(st.light); }
        let Some(icons) = st.icons.as_ref() else { return };
        if st.list.is_null() {
            let mut p: *mut c_void = null_mut();
            let hr = CoCreateInstance(&CLSID_TASKBAR_LIST, null_mut(), CLSCTX_INPROC_SERVER, &IID_ITASKBAR_LIST3, &mut p);
            if hr < 0 || p.is_null() { return; }
            let list = p as *mut TaskbarList3;
            if ((*(*list).vtbl).hr_init)(p) < 0 { ((*(*list).vtbl).release)(p); return; }
            st.list = list;
        }
        let buttons = [button(ID_PREV, icons.prev, "Previous"), toggle_button(icons), button(ID_NEXT, icons.next, "Next")];
        let list = st.list;
        let hr = ((*(*list).vtbl).thumb_bar_add_buttons)(list as *mut c_void, hwnd, buttons.len() as u32, buttons.as_ptr());
        if hr >= 0 { st.added = true; }
    }

    unsafe fn refresh_toggle(hwnd: HWND, st: &mut State) {
        if !st.added { ensure_buttons(hwnd, st); return; }
        let (Some(icons), false) = (st.icons.as_ref(), st.list.is_null()) else { return };
        let b = toggle_button(icons);
        let list = st.list;
        ((*(*list).vtbl).thumb_bar_update_buttons)(list as *mut c_void, hwnd, 1, &b);
    }

    /// The Windows theme changed: redraw the glyphs in the colour that shows up on it.
    unsafe fn restyle(hwnd: HWND, st: &mut State) {
        let light = taskbar_is_light();
        if light == st.light || st.icons.is_none() { return; }
        let Some(fresh) = make_icons(light) else { return };
        st.light = light;
        let old = st.icons.replace(fresh);
        if st.added && !st.list.is_null() {
            if let Some(icons) = st.icons.as_ref() {
                let buttons = [button(ID_PREV, icons.prev, "Previous"), toggle_button(icons), button(ID_NEXT, icons.next, "Next")];
                let list = st.list;
                ((*(*list).vtbl).thumb_bar_update_buttons)(list as *mut c_void, hwnd, buttons.len() as u32, buttons.as_ptr());
            }
        }
        if let Some(o) = old { for h in [o.prev, o.play, o.pause, o.next] { DestroyIcon(h); } }
    }

    unsafe fn release(st: &mut State) {
        if !st.list.is_null() { ((*(*st.list).vtbl).release)(st.list as *mut c_void); st.list = null_mut(); }
        if let Some(i) = st.icons.take() { for h in [i.prev, i.play, i.pause, i.next] { DestroyIcon(h); } }
        st.added = false;
    }

    unsafe extern "system" fn subclass_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, _id: usize, data: usize) -> LRESULT {
        let st = &mut *(data as *mut State);
        if msg == st.created_msg && st.created_msg != 0 {
            // The shell (re)created the taskbar button, e.g. after Explorer restarted.
            release(st);
            ensure_buttons(hwnd, st);
        } else if msg == WM_TB_REFRESH {
            refresh_toggle(hwnd, st);
            return 0;
        } else if msg == WM_SETTINGCHANGE || msg == WM_THEMECHANGED {
            restyle(hwnd, st);
        } else if msg == WM_COMMAND {
            let (code, id) = (((wparam >> 16) & 0xFFFF) as u32, (wparam & 0xFFFF) as u32);
            if code == THBN_CLICKED {
                if let Some(cmd) = command_for(id) {
                    let _ = st.app.emit("taskbar-command", cmd);
                    return 0;
                }
            }
        } else if msg == WM_NCDESTROY {
            RemoveWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID);
            if let Some(set) = INSTALLED.lock().unwrap().as_mut() { set.remove(&(hwnd as usize)); }
            let mut boxed = Box::from_raw(data as *mut State);
            release(&mut boxed);
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    /// Adds the buttons to a window. Must run on the window's own thread (a
    /// synchronous Tauri command does); calling it twice is a no-op.
    pub fn install(hwnd: isize, app: AppHandle) {
        let key = hwnd as usize;
        let mut guard = INSTALLED.lock().unwrap();
        let set = guard.get_or_insert_with(HashSet::new);
        if !set.insert(key) { return; }
        unsafe {
            CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32);
            let created_msg = RegisterWindowMessageW(wide("TaskbarButtonCreated").as_ptr());
            let state = Box::into_raw(Box::new(State { app, created_msg, list: null_mut(), added: false, icons: None, light: false }));
            if SetWindowSubclass(hwnd as HWND, Some(subclass_proc), SUBCLASS_ID, state as usize) == 0 {
                set.remove(&key);
                drop(Box::from_raw(state));
                return;
            }
            // The taskbar button usually exists already, so do not wait for the broadcast.
            ensure_buttons(hwnd as HWND, &mut *state);
        }
    }

    /// Switches the middle button between Play and Pause.
    pub fn set_playing(hwnd: isize, playing: bool) {
        PLAYING.store(playing, Ordering::Relaxed);
        unsafe { PostMessageW(hwnd as HWND, WM_TB_REFRESH, 0, 0) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn button_ids_map_to_commands() {
        assert_eq!(command_for(ID_PREV), Some("prev"));
        assert_eq!(command_for(ID_TOGGLE), Some("toggle"));
        assert_eq!(command_for(ID_NEXT), Some("next"));
        assert_eq!(command_for(7), None);
        assert!(ID_PREV != ID_TOGGLE && ID_TOGGLE != ID_NEXT && ID_PREV != ID_NEXT);
    }

    #[test]
    fn every_glyph_draws_something_white_and_premultiplied() {
        for g in [Glyph::Prev, Glyph::Play, Glyph::Pause, Glyph::Next] {
            let px = glyph_pixels(g);
            assert_eq!(px.len(), ICON_PX * ICON_PX);
            let inked = px.iter().filter(|p| (**p >> 24) > 0).count();
            assert!(inked > 40 && inked < ICON_PX * ICON_PX / 2, "{g:?}: {inked} inked pixels");
            for p in &px {
                let (a, r, gch, b) = ((p >> 24) & 255, (p >> 16) & 255, (p >> 8) & 255, p & 255);
                assert!(r == a && gch == a && b == a, "{g:?}: premultiplied white");
            }
            assert_eq!(px[0] >> 24, 0, "corner stays transparent");
        }
    }

    #[test]
    fn dark_glyphs_for_the_light_theme_are_premultiplied_and_visible() {
        assert_eq!(glyph_tone(true), GLYPH_ON_LIGHT);
        assert_eq!(glyph_tone(false), GLYPH_ON_DARK);
        let light = glyph_pixels_tone(Glyph::Play, glyph_tone(true));
        let dark = glyph_pixels_tone(Glyph::Play, glyph_tone(false));
        assert_eq!(light.len(), dark.len());
        let solid = light.iter().filter(|p| (**p >> 24) == 255).count();
        assert!(solid > 100, "{solid} fully opaque pixels");
        for (l, d) in light.iter().zip(&dark) {
            assert_eq!(l >> 24, d >> 24, "same shape, only the colour differs");
            let (a, c) = (l >> 24, l & 255);
            assert!(c <= a, "premultiplied: colour never exceeds alpha");
            if a == 255 { assert_eq!(c, GLYPH_ON_LIGHT as u32); }
        }
        // The dark glyph really is dark, the white one really is white.
        let peak = |v: &Vec<u32>| v.iter().filter(|p| (**p >> 24) == 255).map(|p| p & 255).max().unwrap();
        assert!(peak(&light) < 64 && peak(&dark) == 255);
    }

    #[test]
    fn prev_and_next_are_mirror_images_and_play_differs_from_pause() {
        let (p, n) = (glyph_pixels(Glyph::Prev), glyph_pixels(Glyph::Next));
        let mut diff = 0;
        for y in 0..ICON_PX { for x in 0..ICON_PX {
            if (p[y * ICON_PX + x] >> 24).abs_diff(n[y * ICON_PX + (ICON_PX - 1 - x)] >> 24) > 3 { diff += 1; }
        } }
        assert!(diff < 24, "prev mirrors next ({diff} differing pixels)");
        assert_ne!(glyph_pixels(Glyph::Play), glyph_pixels(Glyph::Pause));
    }
}
