//! Edge snapping ("magnetic" windows), v1.5.0.
//!
//! While a Melo window is being dragged, an edge that comes within a few pixels
//! of the desktop's work area (the screen minus the taskbar) is pulled onto it,
//! so the window sits flush against the edge or corner. It is a pull, not a
//! wall: keep dragging past the release distance and the window goes wherever
//! the pointer takes it, partly off screen included.
//!
//! The geometry is plain, platform-independent code (unit-tested below). On
//! Windows it runs inside the window procedure's `WM_MOVING` message, which
//! lets the position be corrected BEFORE the window is moved — no flicker, unlike
//! correcting it afterwards from a JS move event.

// Only the Windows glue below drives the geometry; other platforms just compile it.
#![cfg_attr(not(windows), allow(dead_code))]

use std::sync::atomic::{AtomicBool, Ordering};

/// Grab distance in logical pixels (multiplied by the monitor scale).
pub const SNAP_DISTANCE: f64 = 10.0;
/// A held edge keeps its grip until the pointer is this far from it.
pub const RELEASE_DISTANCE: f64 = 22.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// Which side of the work area an axis is currently held against.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Held {
    #[default]
    None,
    Min,
    Max,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct SnapState {
    pub x: Held,
    pub y: Held,
}

/// The "Snap windows to screen edges" setting (Settings → General). On by default.
pub static ENABLED: AtomicBool = AtomicBool::new(true);

pub fn set_enabled(on: bool) {
    ENABLED.store(on, Ordering::Relaxed);
}

pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

struct Axis {
    pos: i32,
    size: i32,
    lo: i32,
    hi: i32,
    held: Held,
    lo_free: bool,
    hi_free: bool,
    snap: f64,
    release: f64,
}

fn snap_axis(a: &Axis) -> (i32, Held) {
    let d_lo = (a.pos - a.lo).abs() as f64;
    let d_hi = (a.pos + a.size - a.hi).abs() as f64;
    // The edge already held keeps priority until the release distance.
    if a.held == Held::Min && a.lo_free && d_lo <= a.release {
        return (a.lo, Held::Min);
    }
    if a.held == Held::Max && a.hi_free && d_hi <= a.release {
        return (a.hi - a.size, Held::Max);
    }
    let can_lo = a.lo_free && d_lo <= a.snap;
    let can_hi = a.hi_free && d_hi <= a.snap;
    if can_lo && (!can_hi || d_lo <= d_hi) {
        return (a.lo, Held::Min);
    }
    if can_hi {
        return (a.hi - a.size, Held::Max);
    }
    (a.pos, Held::None)
}

/// Work area of the monitor the window overlaps most (the nearest one when it is off every screen).
pub fn pick_area(win: Rect, areas: &[Rect]) -> Option<usize> {
    let mut best: Option<usize> = None;
    let mut best_overlap: i64 = -1;
    let mut best_dist = f64::MAX;
    let cx = win.x as f64 + win.w as f64 / 2.0;
    let cy = win.y as f64 + win.h as f64 / 2.0;
    for (i, m) in areas.iter().enumerate() {
        let ox = (win.x + win.w).min(m.x + m.w) - win.x.max(m.x);
        let oy = (win.y + win.h).min(m.y + m.h) - win.y.max(m.y);
        let overlap: i64 = if ox > 0 && oy > 0 { ox as i64 * oy as i64 } else { 0 };
        let dx = (m.x as f64 - cx).max(0.0).max(cx - (m.x + m.w) as f64);
        let dy = (m.y as f64 - cy).max(0.0).max(cy - (m.y + m.h) as f64);
        let dist = dx.hypot(dy);
        if overlap > best_overlap || (overlap == best_overlap && overlap == 0 && dist < best_dist) {
            best = Some(i);
            best_overlap = overlap;
            best_dist = dist;
        }
    }
    best
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Side {
    Left,
    Right,
    Top,
    Bottom,
}

/// True when another monitor continues past this side of `areas[idx]` (an inner seam, not a desktop edge).
fn has_neighbour(areas: &[Rect], idx: usize, side: Side) -> bool {
    const TOL: i32 = 3;
    let a = areas[idx];
    areas.iter().enumerate().any(|(i, o)| {
        if i == idx {
            return false;
        }
        let v_overlap = (a.y + a.h).min(o.y + o.h) - a.y.max(o.y) > 0;
        let h_overlap = (a.x + a.w).min(o.x + o.w) - a.x.max(o.x) > 0;
        match side {
            Side::Left => v_overlap && (o.x + o.w - a.x).abs() <= TOL,
            Side::Right => v_overlap && (o.x - (a.x + a.w)).abs() <= TOL,
            Side::Top => h_overlap && (o.y + o.h - a.y).abs() <= TOL,
            Side::Bottom => h_overlap && (o.y - (a.y + a.h)).abs() <= TOL,
        }
    })
}

/// New top-left for a window at `win` (physical pixels) given every monitor's work
/// area. `scale` converts the logical distances to physical pixels.
pub fn snap_rect(win: Rect, areas: &[Rect], state: SnapState, scale: f64) -> (i32, i32, SnapState) {
    let Some(idx) = pick_area(win, areas) else {
        return (win.x, win.y, state);
    };
    let area = areas[idx];
    let snap = SNAP_DISTANCE * scale;
    let release = RELEASE_DISTANCE * scale;
    let (x, hx) = snap_axis(&Axis {
        pos: win.x,
        size: win.w,
        lo: area.x,
        hi: area.x + area.w,
        held: state.x,
        lo_free: !has_neighbour(areas, idx, Side::Left),
        hi_free: !has_neighbour(areas, idx, Side::Right),
        snap,
        release,
    });
    let (y, hy) = snap_axis(&Axis {
        pos: win.y,
        size: win.h,
        lo: area.y,
        hi: area.y + area.h,
        held: state.y,
        lo_free: !has_neighbour(areas, idx, Side::Top),
        hi_free: !has_neighbour(areas, idx, Side::Bottom),
        snap,
        release,
    });
    (x, y, SnapState { x: hx, y: hy })
}

/// Where the drag says the window is: its position when the drag began plus how far the
/// pointer has travelled since. Windows hands WM_MOVING a rectangle that already includes
/// our earlier corrections, so a window held on an edge would never see the pointer
/// move away — the raw position has to come from the pointer itself.
pub fn raw_position(origin: (i32, i32), cursor_start: (i32, i32), cursor_now: (i32, i32)) -> (i32, i32) {
    (origin.0 + cursor_now.0 - cursor_start.0, origin.1 + cursor_now.1 - cursor_start.1)
}

#[cfg(test)]
mod tests {
    use super::*;

    // One 1920x1040 work area (1080 screen minus a 40px taskbar), window 450x300.
    const AREA: Rect = Rect { x: 0, y: 0, w: 1920, h: 1040 };
    fn win(x: i32, y: i32) -> Rect {
        Rect { x, y, w: 450, h: 300 }
    }
    const FREE: SnapState = SnapState { x: Held::None, y: Held::None };

    #[test]
    fn edges_and_corners_are_pulled_on() {
        let r = snap_rect(win(7, 400), &[AREA], FREE, 1.0);
        assert_eq!((r.0, r.1, r.2), (0, 400, SnapState { x: Held::Min, y: Held::None }));
        assert_eq!(snap_rect(win(1475, 400), &[AREA], FREE, 1.0).0, 1470, "right edge lands on 1920");
        let c = snap_rect(win(6, 1045 - 300), &[AREA], FREE, 1.0);
        assert_eq!((c.0, c.1), (0, 740), "the bottom edge is the work area, not the taskbar");
        assert_eq!(c.2, SnapState { x: Held::Min, y: Held::Max });
    }

    #[test]
    fn far_from_every_edge_nothing_moves() {
        let r = snap_rect(win(500, 400), &[AREA], FREE, 1.0);
        assert_eq!((r.0, r.1, r.2), (500, 400, FREE));
    }

    #[test]
    fn the_pull_is_sticky_then_lets_go() {
        let held = snap_rect(win(5, 400), &[AREA], FREE, 1.0).2;
        assert_eq!(snap_rect(win(18, 400), &[AREA], held, 1.0).0, 0, "still held at 18px (inside 22)");
        let free = snap_rect(win(30, 400), &[AREA], held, 1.0);
        assert_eq!(free.0, 30, "past the release distance the window follows the pointer");
        assert_eq!(free.2.x, Held::None);
        assert_eq!(snap_rect(win(18, 400), &[AREA], FREE, 1.0).0, 18, "18px is outside the 10px grab distance");
    }

    #[test]
    fn a_held_window_is_released_by_pointer_travel_not_by_its_own_position() {
        // Grab at (100,500) with the window at x=5, then drag the pointer left-to-right.
        let mut st = SnapState::default();
        let mut shown_x = 0;
        for dx in [0, 4, 9, 14, 20, 26, 40] {
            let raw = raw_position((5, 400), (100, 500), (100 + dx, 500));
            let r = snap_rect(win(raw.0, raw.1), &[AREA], st, 1.0);
            st = r.2;
            shown_x = r.0;
        }
        assert_eq!(shown_x, 45, "40px of travel leaves the edge (window raw x = 45)");
        assert_eq!(st.x, Held::None);
    }

    #[test]
    fn dragging_off_screen_is_never_blocked() {
        let r = snap_rect(win(-200, 400), &[AREA], SnapState { x: Held::Min, y: Held::None }, 1.0);
        assert_eq!(r.0, -200);
    }

    #[test]
    fn distances_follow_the_display_scale() {
        assert_eq!(snap_rect(win(18, 400), &[AREA], FREE, 2.0).0, 0, "18 physical px = 9 logical at 200%");
        assert_eq!(snap_rect(win(25, 400), &[AREA], FREE, 2.0).0, 25);
    }

    #[test]
    fn the_seam_between_two_monitors_is_not_an_edge() {
        let left = Rect { x: 0, y: 0, w: 1920, h: 1040 };
        let right = Rect { x: 1920, y: 0, w: 1920, h: 1040 };
        assert_eq!(snap_rect(win(1466, 300), &[left, right], FREE, 1.0).0, 1466);
        assert_eq!(snap_rect(win(4, 300), &[left, right], FREE, 1.0).0, 0);
        assert_eq!(snap_rect(win(3836 - 450, 300), &[left, right], FREE, 1.0).0, 3840 - 450);
    }

    #[test]
    fn the_monitor_with_the_largest_overlap_provides_the_edges() {
        let a = Rect { x: 0, y: 0, w: 1000, h: 800 };
        let b = Rect { x: 1000, y: 0, w: 1000, h: 800 };
        assert_eq!(pick_area(Rect { x: 900, y: 10, w: 450, h: 300 }, &[a, b]), Some(1));
        assert_eq!(pick_area(Rect { x: 700, y: 10, w: 450, h: 300 }, &[a, b]), Some(0));
        assert_eq!(pick_area(Rect { x: 5000, y: 5000, w: 10, h: 10 }, &[a, b]), Some(1), "off every screen: the nearest");
        assert_eq!(pick_area(AREA, &[]), None);
    }
}

// ---------------------------------------------------------------------------
// Windows glue: a window-procedure subclass that rewrites WM_MOVING.
// ---------------------------------------------------------------------------
#[cfg(windows)]
pub mod win {
    use super::{enabled, raw_position, snap_rect, Rect, SnapState};
    use std::collections::HashSet;
    use std::sync::Mutex;
    use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM, LRESULT, POINT, RECT, TRUE, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO};
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetCursorPos, GetWindowRect};

    const WM_MOVING: u32 = 0x0216;
    const WM_ENTERSIZEMOVE: u32 = 0x0231;
    const WM_EXITSIZEMOVE: u32 = 0x0232;
    const WM_NCDESTROY: u32 = 0x0082;
    const VK_MENU: i32 = 0x12; // Alt
    const SUBCLASS_ID: usize = 0x4D45_4C4F; // "MELO"

    /// Per-window drag bookkeeping.
    #[derive(Default)]
    struct Drag {
        snap: SnapState,
        /// (window top-left, pointer) when the drag began.
        origin: Option<((i32, i32), (i32, i32))>,
    }

    fn cursor() -> (i32, i32) {
        let mut p = POINT { x: 0, y: 0 };
        unsafe { GetCursorPos(&mut p) };
        (p.x, p.y)
    }

    fn begin(hwnd: HWND, drag: &mut Drag) {
        let mut r: RECT = unsafe { std::mem::zeroed() };
        if unsafe { GetWindowRect(hwnd, &mut r) } != 0 {
            drag.origin = Some(((r.left, r.top), cursor()));
        }
        drag.snap = SnapState::default();
    }

    static INSTALLED: Mutex<Option<HashSet<usize>>> = Mutex::new(None);

    unsafe extern "system" fn collect(mon: HMONITOR, _dc: HDC, _rc: *mut RECT, data: LPARAM) -> BOOL {
        let out = &mut *(data as *mut Vec<Rect>);
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if GetMonitorInfoW(mon, &mut info) != 0 {
            let r = info.rcWork;
            out.push(Rect { x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top });
        }
        TRUE
    }

    /// Work area of every monitor, in physical pixels.
    fn work_areas() -> Vec<Rect> {
        let mut v: Vec<Rect> = Vec::new();
        unsafe {
            EnumDisplayMonitors(std::ptr::null_mut(), std::ptr::null(), Some(collect), &mut v as *mut Vec<Rect> as LPARAM);
        }
        v
    }

    unsafe extern "system" fn subclass_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, _id: usize, data: usize) -> LRESULT {
        let drag = &mut *(data as *mut Drag);
        match msg {
            // A new drag starts with nothing held.
            WM_ENTERSIZEMOVE => begin(hwnd, drag),
            WM_EXITSIZEMOVE => drag.origin = None,
            WM_MOVING => {
                if lparam != 0 {
                    let r = &mut *(lparam as *mut RECT);
                    let (w, h) = (r.right - r.left, r.bottom - r.top);
                    if drag.origin.is_none() {
                        // No ENTERSIZEMOVE seen: the rectangle is still the unmodified window.
                        drag.origin = Some(((r.left, r.top), cursor()));
                    }
                    let (origin, start) = drag.origin.unwrap_or(((r.left, r.top), cursor()));
                    // Where the pointer says the window is, whatever we did to it before.
                    let (rx, ry) = raw_position(origin, start, cursor());
                    let alt = (GetAsyncKeyState(VK_MENU) as u16 & 0x8000) != 0; // Alt = move freely
                    let (x, y) = if enabled() && !alt {
                        let dpi = GetDpiForWindow(hwnd);
                        let scale = if dpi == 0 { 1.0 } else { dpi as f64 / 96.0 };
                        let (x, y, next) = snap_rect(Rect { x: rx, y: ry, w, h }, &work_areas(), drag.snap, scale);
                        drag.snap = next;
                        (x, y)
                    } else {
                        drag.snap = SnapState::default();
                        (rx, ry)
                    };
                    r.left = x;
                    r.top = y;
                    r.right = x + w;
                    r.bottom = y + h;
                }
            }
            WM_NCDESTROY => {
                RemoveWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID);
                if let Some(set) = INSTALLED.lock().unwrap().as_mut() {
                    set.remove(&(hwnd as usize));
                }
                drop(Box::from_raw(data as *mut Drag));
            }
            _ => {}
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    /// Installs the snapping subclass on a window; calling it twice for the same window is a no-op.
    pub fn install(hwnd: isize) {
        let key = hwnd as usize;
        let mut guard = INSTALLED.lock().unwrap();
        let set = guard.get_or_insert_with(HashSet::new);
        if !set.insert(key) {
            return;
        }
        let data = Box::into_raw(Box::new(Drag::default())) as usize;
        let ok = unsafe { SetWindowSubclass(hwnd as HWND, Some(subclass_proc), SUBCLASS_ID, data) };
        if ok == 0 {
            set.remove(&key);
            unsafe { drop(Box::from_raw(data as *mut Drag)) };
        }
    }
}
