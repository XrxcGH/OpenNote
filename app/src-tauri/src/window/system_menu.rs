//! The system menu (ARCHITECTURE.md section 10.7). WebView2 can swallow Alt+Space while it has focus, so the
//! interface's `window.systemMenu` command (Alt+Space) calls `window_show_system_menu`, which opens the real menu
//! from `GetSystemMenu` with `TrackPopupMenu` and posts the chosen `WM_SYSCOMMAND`, as Windows does. Right-clicking
//! the Snap Layouts overlay opens it too; WebView2 opens it itself for a right-click on an `app-region: drag` area.

use tauri::{Manager, WebviewWindow};

use super::{caption::CaptionOverlay, Point};
use crate::ipc::IpcResult;

/// Where the menu opens without a point: the client area's start corner, below the title bar when the page has
/// reported its caption layout.
pub fn default_anchor(title_bar_bottom: Option<f64>) -> Point {
    Point {
        x: 0.0,
        y: title_bar_bottom.filter(|y| y.is_finite() && *y > 0.0).unwrap_or(0.0),
    }
}

/// Opens the system menu at `at`, in physical pixels relative to the client area, or at [`default_anchor`].
pub fn show(window: &WebviewWindow, at: Option<Point>) -> IpcResult<()> {
    let bottom = window
        .state::<CaptionOverlay>()
        .layout()
        .map(|layout| layout.maximize.y + layout.maximize.height);
    let anchor = at.unwrap_or_else(|| default_anchor(bottom));
    platform::show(window, anchor)
}

#[cfg(windows)]
pub use platform::track;

#[cfg(windows)]
mod platform {
    use std::{cell::Cell, sync::OnceLock};

    use tauri::WebviewWindow;
    use windows::{
        core::w,
        Win32::{
            Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
            Graphics::Gdi::ClientToScreen,
            UI::{
                Shell::{DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass},
                WindowsAndMessaging::{
                    EnableMenuItem, EndMenu, GetSystemMenu, GetWindowLongPtrW, IsIconic, IsZoomed, PostMessageW,
                    RegisterWindowMessageW, SetForegroundWindow, TrackPopupMenu, GWL_EXSTYLE, GWL_STYLE, MF_BYCOMMAND,
                    MF_ENABLED, MF_GRAYED, SC_CLOSE, SC_MAXIMIZE, SC_MINIMIZE, SC_MOVE, SC_RESTORE, SC_SIZE,
                    TPM_LAYOUTRTL, TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_NCDESTROY, WM_SYSCOMMAND, WS_EX_LAYOUTRTL,
                    WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_SIZEBOX,
                },
            },
        },
    };

    use super::Point;
    use crate::ipc::IpcResult;

    /// Identifies the subclass that opens the menu among the window's others ("ONSM").
    const SUBCLASS_ID: usize = 0x4F4E_534D;

    thread_local! {
        /// Whether this thread's window has the system menu open.
        static OPEN: Cell<bool> = const { Cell::new(false) };
    }

    /// The private message that asks a window to open its system menu, with the screen point in `wparam` and
    /// `lparam`.
    fn open_message() -> u32 {
        static MESSAGE: OnceLock<u32> = OnceLock::new();
        // SAFETY: the name is a NUL-terminated constant.
        *MESSAGE.get_or_init(|| unsafe { RegisterWindowMessageW(w!("OpenNote.OpenSystemMenu")) })
    }

    pub fn show(window: &WebviewWindow, anchor: Point) -> IpcResult<()> {
        let target = window.clone();
        window.run_on_main_thread(move || {
            let Ok(hwnd) = target.hwnd() else {
                return;
            };
            // The anchor is a validated client point in physical pixels, well inside `i32`.
            #[allow(clippy::cast_possible_truncation)]
            let mut point = POINT {
                x: anchor.x.round() as i32,
                y: anchor.y.round() as i32,
            };
            // SAFETY: `hwnd` is the live main window, and this runs on the thread that owns it.
            unsafe {
                let _ = ClientToScreen(hwnd, &mut point);
            }
            request(hwnd, point);
        })?;
        Ok(())
    }

    /// Asks `hwnd` to open its system menu at a screen point, from its own window procedure, once the caller has
    /// returned. It must run on the thread that owns `hwnd`.
    ///
    /// `TrackPopupMenu` runs a modal message loop until the menu closes. Run inside a main-thread task, it kept
    /// that task from ending, and tao holds every later event and task until the current one ends. So while the
    /// menu stayed open, no tool window opened, and the title stopped updating (walk 12, T3-E05-1). Opened from
    /// the window procedure, the menu's loop hands those on as they come, as the native Alt+Space menu does.
    pub fn request(hwnd: HWND, at: POINT) {
        // SAFETY: `hwnd` is a live window on this thread, as `SetWindowSubclass` requires. The subclass keeps no
        // data, and it removes itself at `WM_NCDESTROY`.
        unsafe {
            let mut data = 0;
            let installed = GetWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID, Some(&mut data)).as_bool()
                || SetWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID, 0).as_bool();
            if !installed {
                log::warn!("Couldn't subclass the window for its system menu.");
                return;
            }
            // Screen points fit in 32 bits; the procedure reads them back the same way.
            #[allow(clippy::cast_sign_loss, clippy::cast_possible_wrap)]
            let (x, y) = (WPARAM(at.x as u32 as usize), LPARAM(at.y as isize));
            let _ = PostMessageW(Some(hwnd), open_message(), x, y);
        }
    }

    /// Whether this thread's window has its system menu open.
    #[cfg(test)]
    pub fn is_open() -> bool {
        OPEN.with(Cell::get)
    }

    unsafe extern "system" fn subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        // SAFETY: Windows calls this on the window's own thread, with the window's live handle.
        unsafe {
            if msg == open_message() {
                if OPEN.with(Cell::get) {
                    // A second request while the menu is open closes it, as a second Alt+Space does.
                    let _ = EndMenu();
                } else {
                    #[allow(clippy::cast_possible_truncation)]
                    let at = POINT {
                        x: wparam.0 as u32 as i32,
                        y: lparam.0 as i32,
                    };
                    OPEN.with(|open| open.set(true));
                    track(hwnd, at);
                    OPEN.with(|open| open.set(false));
                }
                return LRESULT(0);
            }
            if msg == WM_NCDESTROY {
                let _ = RemoveWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID);
            }
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
    }

    /// Opens the window's system menu at a screen point, with its items enabled for the window's state, and posts
    /// the chosen command. It must run on the thread that owns `hwnd`.
    pub fn track(hwnd: HWND, at: POINT) {
        // SAFETY: `hwnd` is the live main window on its own thread; the menu belongs to it.
        unsafe {
            let menu = GetSystemMenu(hwnd, false);
            if menu.is_invalid() {
                return;
            }
            let style = u32::try_from(GetWindowLongPtrW(hwnd, GWL_STYLE)).unwrap_or_default();
            let ex_style = u32::try_from(GetWindowLongPtrW(hwnd, GWL_EXSTYLE)).unwrap_or_default();
            let (maximized, minimized) = (IsZoomed(hwnd).as_bool(), IsIconic(hwnd).as_bool());
            let normal = !maximized && !minimized;
            let items = [
                (SC_RESTORE, !normal),
                (SC_MOVE, normal),
                (SC_SIZE, normal && style & WS_SIZEBOX.0 != 0),
                (SC_MINIMIZE, !minimized && style & WS_MINIMIZEBOX.0 != 0),
                (SC_MAXIMIZE, !maximized && style & WS_MAXIMIZEBOX.0 != 0),
                (SC_CLOSE, true),
            ];
            for (command, enabled) in items {
                let state = if enabled { MF_ENABLED } else { MF_GRAYED };
                let _ = EnableMenuItem(menu, command, MF_BYCOMMAND | state);
            }
            // The menu closes at once unless its owner is the foreground window.
            let _ = SetForegroundWindow(hwnd);
            let mut flags = TPM_RETURNCMD | TPM_RIGHTBUTTON;
            if ex_style & WS_EX_LAYOUTRTL.0 != 0 {
                flags |= TPM_LAYOUTRTL;
            }
            let chosen = TrackPopupMenu(menu, flags, at.x, at.y, None, hwnd, None).0;
            if let Ok(command) = usize::try_from(chosen) {
                if command != 0 {
                    let _ = PostMessageW(Some(hwnd), WM_SYSCOMMAND, WPARAM(command), LPARAM(0));
                }
            }
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use tauri::WebviewWindow;

    use super::Point;
    use crate::ipc::IpcResult;

    /// Other systems draw their own window menus.
    pub fn show(_window: &WebviewWindow, _anchor: Point) -> IpcResult<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_below_the_title_bar_at_the_start_corner() {
        assert_eq!(default_anchor(Some(60.0)), Point { x: 0.0, y: 60.0 });
    }

    #[test]
    fn opens_at_the_client_corner_without_a_layout() {
        assert_eq!(default_anchor(None), Point { x: 0.0, y: 0.0 });
        assert_eq!(default_anchor(Some(f64::NAN)), Point { x: 0.0, y: 0.0 });
    }

    /// The menu opens from the window procedure after the caller returns, so the caller, a main-thread task,
    /// never waits in the menu's modal loop (walk 12, T3-E05-1). A timer that fires inside that loop checks the
    /// order, then closes the menu.
    #[cfg(windows)]
    #[test]
    fn opens_the_menu_after_the_caller_returns_and_keeps_messages_moving() {
        use std::{cell::Cell, sync::mpsc, time::Duration};

        use windows::{
            core::w,
            Win32::{
                Foundation::{HWND, POINT},
                UI::WindowsAndMessaging::{
                    CreateWindowExW, DestroyWindow, DispatchMessageW, EndMenu, GetMessageW, KillTimer, PostQuitMessage,
                    SetTimer, MSG, WINDOW_EX_STYLE, WS_OVERLAPPEDWINDOW,
                },
            },
        };

        thread_local! {
            static RETURNED: Cell<bool> = const { Cell::new(false) };
            static SEEN: Cell<Option<bool>> = const { Cell::new(None) };
            static TICKS: Cell<u32> = const { Cell::new(0) };
        }

        unsafe extern "system" fn tick(hwnd: HWND, _msg: u32, id: usize, _time: u32) {
            // The first tick inside the menu records whether the caller had returned by then.
            if super::platform::is_open() {
                SEEN.with(|seen| seen.set(Some(RETURNED.with(Cell::get))));
                // SAFETY: on the window's own thread, which has the menu open.
                unsafe {
                    let _ = EndMenu();
                }
            }
            // A desktop that can't show menus at all gives up after about five seconds.
            let ticks = TICKS.with(|ticks| ticks.replace(ticks.get() + 1));
            if SEEN.with(Cell::get).is_some() || ticks > 50 {
                // SAFETY: the timer belongs to this live window.
                unsafe {
                    let _ = KillTimer(Some(hwnd), id);
                    PostQuitMessage(0);
                }
            }
        }

        let (done, result) = mpsc::channel();
        std::thread::spawn(move || {
            // SAFETY: a plain hidden window on this thread, pumped and destroyed here.
            unsafe {
                let hwnd = CreateWindowExW(
                    WINDOW_EX_STYLE::default(),
                    w!("STATIC"),
                    w!("System menu test"),
                    WS_OVERLAPPEDWINDOW,
                    0,
                    0,
                    120,
                    80,
                    None,
                    None,
                    None,
                    None,
                )
                .expect("a test window");
                let _ = SetTimer(Some(hwnd), 1, 100, Some(tick));
                super::platform::request(hwnd, POINT { x: 10, y: 10 });
                RETURNED.with(|returned| returned.set(true));
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    DispatchMessageW(&msg);
                }
                let _ = DestroyWindow(hwnd);
            }
            let _ = done.send(SEEN.with(Cell::get));
        });
        let seen = result.recv_timeout(Duration::from_secs(20)).expect("the menu closes");
        if seen.is_none() {
            eprintln!("This desktop showed no menu, so the order couldn't be checked.");
        }
        assert_ne!(seen, Some(false), "the menu opened after the caller returned");
    }
}
