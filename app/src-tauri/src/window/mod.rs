//! The main window: creating it, its WebView2 settings, the frame, placement, and the Snap Layouts overlay
//! (ARCHITECTURE.md sections 8.5 and 10), plus the window commands.
//!
//! The main window's config has `"create": false`, so [`create`] builds the window from it. It then adds what only
//! code can set: the background color, the boot script, the data folder, the zoom, the minimum size, the saved
//! placement, and the WebView2 settings.

pub mod caption;
pub mod custom_frame;
pub mod frame;
pub mod placement;
#[cfg(windows)]
pub mod resize_border;
#[cfg(windows)]
pub mod snap_overlay;
#[cfg(windows)]
pub mod subclass;
pub mod system_menu;
pub mod tao_window;
#[cfg(all(test, windows))]
mod test_windows;
pub mod webview;

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
};

use serde::{Deserialize, Serialize};
use tauri::{window::Color, AppHandle, Emitter, Manager, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use crate::{
    appearance::{self, Current, ThemeName},
    boot::{self, Startup},
    events, install,
    ipc::{IpcError, IpcResult},
    lifecycle::{self, ExitReason},
    paths::Paths,
    perf,
    settings::SettingsStore,
    state::DeviceStateStore,
    theme_tokens::Rgb,
    zoom,
};

/// The main window's label, from tauri.conf.json.
pub const MAIN: &str = "main";

/// The longest window title the interface may set, in characters.
pub const MAX_TITLE_CHARS: usize = 200;

/// A point in physical pixels, relative to the client area.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, export_to = crate::BINDINGS))]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

/// The color the window was created with, for the perf log's `windowShown` mark.
struct Background(Rgb);

/// Whether a webview may load `url`. Every OpenNote window stays on the app's own pages: a dropped file, a
/// link, or a script that would load anything else is refused, so nothing else runs with the boot data.
pub fn is_app_url(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => {
            url.host_str() == Some("tauri.localhost")
                || (cfg!(debug_assertions) && url.host_str() == Some("localhost") && url.port() == Some(1420))
        }
        "about" => matches!(url.as_str(), "about:blank" | "about:srcdoc"),
        // A blob address made by the app's own page, as for a download.
        "blob" => tauri::Url::parse(url.path()).is_ok_and(|inner| is_app_url(&inner)),
        _ => false,
    }
}

/// Builds the main window from its config, with its placement, colors, boot script, zoom, and WebView2 settings,
/// and shows it (section 8.5).
///
/// The config says `decorations: false`, for the HTML title bar with its own caption buttons. Those are behind the
/// `shell.customFrame` flag, so the window keeps the native frame unless the flag is on; the page's caption layout
/// report switches the frame either way ([`custom_frame`]). A window created without the native frame gets it back
/// when the page reports no caption buttons in time or its process fails.
///
/// A failure is logged here, so the log says why and not only where (full walk A-A01-6).
pub fn create(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    build_main(app).inspect_err(|error| {
        ::log::error!("The main window could not be made, so OpenNote could not start: {error}");
    })
}

/// The exit code of a start that could not make its main window.
pub const NO_WINDOW_EXIT: i32 = 1;

/// What the person reads when the main window can't be made. The window's browser part (WebView2) is what usually
/// refuses, often while the last OpenNote is still closing and holds its folder.
pub const NO_WINDOW_MESSAGE: &str =
    "OpenNote couldn't open its window, so it closed. Wait a moment and start it again. If this keeps happening, restart the computer.";

/// A browser data folder whose path is longer than this may be too long for WebView2. It adds its own folders
/// below it and stays within the classic 260-character limit, so it fails with 0x80080005 (walk 12, T2-E02-8).
const LONG_WEBVIEW_PATH: usize = 160;

/// What the person reads when the browser data folder's path is probably too long.
const LONG_PATH_MESSAGE: &str = "OpenNote couldn't open its window, so it closed. The path of its data folder is \
    too long for the browser part (WebView2). Use a profile folder with a shorter path, then start OpenNote again.";

/// The text of the message when the main window can't be made: the likely cause, then the error itself.
fn no_window_text(reason: &str, webview: &std::path::Path) -> String {
    let folder = webview.display().to_string();
    if folder.chars().count() > LONG_WEBVIEW_PATH {
        format!("{LONG_PATH_MESSAGE}\n\n{folder}\n\n{reason}")
    } else {
        format!("{NO_WINDOW_MESSAGE}\n\n{reason}")
    }
}

/// Makes the main window at start-up. Returns `false` when it can't be made: the person is told why, and the app
/// is asked to close with [`NO_WINDOW_EXIT`].
///
/// Setup must not return the error: Tauri panics on a setup error ("Failed to setup app", app.rs:1444), which the
/// full walk logged as a panic during a launch (A-A01-6). A missing window is a start that failed, not a crash.
pub fn create_at_start(app: &AppHandle) -> bool {
    open_or_close(
        || create(app),
        |reason| {
            let webview = app
                .try_state::<Paths>()
                .map(|paths| paths.webview.clone())
                .unwrap_or_default();
            webview::show_no_window_message(&no_window_text(&reason, &webview));
            app.exit(NO_WINDOW_EXIT);
        },
    )
    .is_some()
}

/// Runs `make`; on an error hands its text to `close` instead of passing the error on.
fn open_or_close<T, E: std::fmt::Display>(
    make: impl FnOnce() -> Result<T, E>,
    close: impl FnOnce(String),
) -> Option<T> {
    match make() {
        Ok(made) => Some(made),
        Err(error) => {
            close(error.to_string());
            None
        }
    }
}

fn build_main(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let windows = &app.config().app.windows;
    let config = windows
        .iter()
        .find(|window| window.label == MAIN)
        .ok_or(tauri::Error::WindowNotFound)?;
    let settings = app.state::<SettingsStore>().get();
    let state = app.state::<DeviceStateStore>().get();
    let paths = app.state::<Paths>();

    let raw = appearance::read_raw();
    let text_scale = appearance::decode(raw, 1.0).text_scale;
    let zoom = zoom::effective_zoom(
        settings.appearance.text_size.percent(),
        text_scale,
        primary_work_width_dips(app),
    );
    let os = appearance::decode(raw, zoom);
    let data = boot::payload(&app.state::<Startup>(), &settings, &state, &os, install::status(&paths));
    let color = boot::window_color(settings.appearance.theme, &os, boot::system_window_color());
    let Rgb(r, g, b) = color;
    app.manage(Current::new(os));
    app.manage(Background(color));

    let undecorated = custom_frame::at_start(data.channel, &data.flag_overrides, &settings.experimental.flags);
    let builder = WebviewWindowBuilder::from_config(app, config)?
        .decorations(!undecorated)
        .background_color(Color(r, g, b, 255))
        .initialization_script(boot::initialization_script(&data))
        .data_directory(paths.webview.clone())
        .disable_drag_drop_handler()
        .on_navigation(is_app_url)
        .zoom_hotkeys_enabled(false);
    let window = webview::with_driver_args(builder).build()?;
    perf::mark("windowCreated", None);
    webview::configure(&window);
    let lost = window.clone();
    webview::on_page_lost(&window, move || custom_frame::fall_back(&lost, true));
    if undecorated {
        custom_frame::await_first_report(&window);
    }
    zoom::apply(&window, settings.appearance.text_size.percent(), os.text_scale);
    if let Err(error) = frame::set_theme(&window, data.resolved_theme) {
        log::warn!("Couldn't color the window frame: {error}");
    }
    if let Err(error) = frame::install_subclass(&window) {
        log::warn!("Couldn't listen for Windows messages: {error}");
    }
    watch(&window);
    perf::mark("webviewCreated", None);
    if lifecycle::SHOW_EARLY {
        let restored = state
            .window
            .placement
            .as_ref()
            .is_some_and(|saved| placement::restore(&window, saved));
        if !restored {
            let _ = window.center();
        }
        show(app);
    } else {
        show_after_fallback_delay(window.clone());
    }
    Ok(window)
}

/// The primary monitor's work area width in DIPs, for the first zoom before a window exists to ask.
fn primary_work_width_dips(app: &AppHandle) -> f64 {
    match app.primary_monitor() {
        Ok(Some(monitor)) => f64::from(monitor.work_area().size.width) / monitor.scale_factor().max(1.0),
        _ => f64::MAX,
    }
}

/// Keeps the placement, the maximized state, and closing in step with the window.
fn watch(window: &WebviewWindow) {
    let app = window.app_handle().clone();
    let saver = placement::Saver::default();
    let maximized = Arc::new(AtomicBool::new(window.is_maximized().unwrap_or(false)));
    let watched = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            lifecycle::on_close_requested(&app);
        }
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            saver.schedule(&app);
            let now = watched.is_maximized().unwrap_or(false);
            if maximized.swap(now, Ordering::AcqRel) != now {
                if let Err(error) = app.emit_to(MAIN, events::WINDOW_MAXIMIZED, now) {
                    log::warn!("Couldn't send {}: {error}", events::WINDOW_MAXIMIZED);
                }
            }
        }
        _ => {}
    });
}

/// Shows the main window if it's hidden, and notes the first time in the perf log with the color it was painted
/// with. Restoring a saved placement can already have shown the window, so the note doesn't depend on that.
pub fn show(app: &AppHandle) {
    static NOTED: AtomicBool = AtomicBool::new(false);
    let Some(window) = app.get_webview_window(MAIN) else {
        return;
    };
    if !window.is_visible().unwrap_or(false) {
        let _ = window.show();
        let _ = window.set_focus();
    }
    if !NOTED.swap(true, Ordering::AcqRel) {
        let detail = app.try_state::<Background>().map(|color| perf::hex(color.0));
        perf::mark("windowShown", detail.as_deref());
    }
}

/// Brings the main window forward for a second launch, and passes its arguments to the interface as
/// `window://forwarded-args`.
pub fn receive_forwarded(app: &AppHandle, args: Vec<String>) {
    // The jump list's "New quick note" opens the capture window and leaves the main window where it is.
    if args.iter().any(|arg| arg == crate::shellqol::QUICK_NOTE_ARG) {
        if let Err(error) = crate::shellqol::windows_ops::open_capture(app) {
            log::warn!("Couldn't open quick capture: {error}");
        }
        return;
    }
    // A file opened from Explorer while the app runs: the person chose it, so the interface may open it.
    crate::interop::open_files::grant_forwarded(&args);
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    // The interface may not be listening yet, or may miss the event: it takes the link from here as well.
    crate::deeplink::remember_launch(&args);
    log::info!("Passing {} argument(s) from a second launch to the window.", args.len());
    if let Err(error) = app.emit_to(MAIN, events::WINDOW_FORWARDED_ARGS, args) {
        log::warn!("Couldn't pass a second launch's arguments on: {error}");
    }
}

/// Shows a hidden main window after the first-paint fallback, in case the page never paints.
fn show_after_fallback_delay(window: WebviewWindow) {
    thread::spawn(move || {
        thread::sleep(lifecycle::FIRST_PAINT_FALLBACK);
        show(window.app_handle());
    });
}

#[tauri::command]
pub fn window_minimize(window: WebviewWindow) -> IpcResult<()> {
    Ok(window.minimize()?)
}

#[tauri::command]
pub fn window_toggle_maximize(window: WebviewWindow) -> IpcResult<()> {
    if window.is_maximized()? {
        Ok(window.unmaximize()?)
    } else {
        Ok(window.maximize()?)
    }
}

/// Closes the window it is called from through the exit handshake, as the caption button, Alt+F4, and the taskbar
/// do: the main window closes the app, and a window beside it closes on its own after it saves.
#[tauri::command]
pub fn window_close(app: AppHandle, window: WebviewWindow) -> IpcResult<()> {
    if window.label() == MAIN {
        lifecycle::request_exit(&app, ExitReason::Close);
    } else {
        window.close()?;
    }
    Ok(())
}

#[tauri::command]
pub fn window_set_title(window: WebviewWindow, title: String) -> IpcResult<()> {
    if title.chars().count() > MAX_TITLE_CHARS {
        return Err(IpcError::invalid(
            "title",
            "The window title is longer than 200 characters.",
        ));
    }
    Ok(window.set_title(&title)?)
}

/// Opens the real system menu at `at`, in physical pixels relative to the client area, or at the title bar's start
/// corner when `at` is `None` (section 10.7).
#[tauri::command]
pub fn window_show_system_menu(window: WebviewWindow, at: Option<Point>) -> IpcResult<()> {
    let usable = |value: f64| value.is_finite() && value.abs() <= 100_000.0;
    if at.is_some_and(|at| !usable(at.x) || !usable(at.y)) {
        return Err(IpcError::invalid("at", "The menu's position isn't a usable point."));
    }
    system_menu::show(&window, at)
}

/// Sets the frame colors for the theme the page shows.
#[tauri::command]
pub fn window_set_frame_theme(window: WebviewWindow, theme: ThemeName) -> IpcResult<()> {
    frame::set_theme(&window, theme)
}

#[cfg(test)]
mod start_tests {
    use std::path::PathBuf;

    use super::{no_window_text, open_or_close, NO_WINDOW_MESSAGE};

    /// A profile folder of about 221 characters made WebView2 fail with 0x80080005 and the app close (walk 12,
    /// T2-E02-8). The message names the long path and the folder, not "wait a moment".
    #[test]
    fn a_data_folder_with_a_long_path_is_named_as_the_cause() {
        let reason = "failed to create webview: WebView2 error 0x80080005";
        let long = PathBuf::from(format!("C:\\{}\\local\\webview", "p".repeat(221)));
        let text = no_window_text(reason, &long);
        assert!(text.contains("too long"), "{text}");
        assert!(text.contains(&long.display().to_string()), "{text}");
        assert!(text.ends_with(reason));
        assert!(!text.contains(NO_WINDOW_MESSAGE));

        let short = PathBuf::from("C:\\Users\\sam\\AppData\\Local\\OpenNote\\webview");
        let text = no_window_text(reason, &short);
        assert_eq!(text, format!("{NO_WINDOW_MESSAGE}\n\n{reason}"));
    }

    #[test]
    fn a_window_that_cannot_be_made_closes_the_app_instead_of_failing_setup() {
        let mut told = None;
        let made: Option<u8> = open_or_close(
            || Err::<u8, _>("WebView2 error 0x8007139F"),
            |reason| told = Some(reason),
        );
        assert_eq!(made, None);
        assert_eq!(told.as_deref(), Some("WebView2 error 0x8007139F"));
    }

    #[test]
    fn a_window_that_is_made_is_kept() {
        let mut closed = false;
        let made = open_or_close(|| Ok::<u8, String>(7), |_| closed = true);
        assert_eq!(made, Some(7));
        assert!(!closed);
    }
}

#[cfg(test)]
mod navigation_tests {
    use super::is_app_url;

    fn allowed(url: &str) -> bool {
        is_app_url(&tauri::Url::parse(url).expect("a URL"))
    }

    #[test]
    fn windows_stay_on_the_apps_own_pages() {
        assert!(allowed("http://tauri.localhost/index.html?tool=timers"));
        assert!(allowed("https://tauri.localhost/print.html"));
        assert!(allowed("tauri://localhost/index.html"));
        assert!(allowed("about:blank"));
        assert!(allowed("about:srcdoc"));
        assert!(allowed(
            "blob:http://tauri.localhost/0b6a7c1e-1111-2222-3333-444455556666"
        ));
    }

    #[test]
    fn a_dropped_file_or_another_site_is_refused() {
        assert!(!allowed("file:///C:/Users/sam/Downloads/notes.html"));
        assert!(!allowed("https://example.com/"));
        assert!(!allowed("http://opennote-asset.localhost/page/asset"));
        assert!(!allowed("http://tauri.localhost.example.com/"));
        assert!(!allowed("blob:https://example.com/0b6a7c1e"));
        assert!(!allowed("data:text/html,hi"));
    }
}
