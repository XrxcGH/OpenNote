//! WebView2 settings and the runtime check (ARCHITECTURE.md section 8.6). Phase 2 needs WebView2 130 or later
//! for `popover`, CSS anchor positioning, `@starting-style`, `inert`, and `interpolate-size`.
//!
//! Rust reads the installed version with `GetAvailableCoreWebView2BrowserVersionString` before it creates the
//! window. When it's missing or older, a native message offers the WebView2 Runtime download page. It never
//! downloads anything itself. [`configure`] then turns off the browser's own accelerator keys (release builds),
//! browser zoom, pinch zoom, swipe navigation, and the status bar, because the app owns those.

use tauri::WebviewWindow;

/// The oldest WebView2 Runtime major version Phase 2 supports.
pub const MIN_RUNTIME_MAJOR: u32 = 130;

/// Microsoft's page for the WebView2 Runtime. The message opens it only when the person says yes.
pub const DOWNLOAD_PAGE: &str = "https://developer.microsoft.com/microsoft-edge/webview2/";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuntimeCheck {
    Supported { version: String },
    Missing,
    TooOld { version: String },
}

impl RuntimeCheck {
    /// The installed version, when there is one.
    pub fn version(&self) -> Option<&str> {
        match self {
            Self::Supported { version } | Self::TooOld { version } => Some(version),
            Self::Missing => None,
        }
    }
}

/// Judges an installed version string, or its absence.
pub fn classify(version: Option<String>) -> RuntimeCheck {
    match version.filter(|version| !version.trim().is_empty()) {
        None => RuntimeCheck::Missing,
        Some(version) if meets_minimum(&version) => RuntimeCheck::Supported { version },
        Some(version) => RuntimeCheck::TooOld { version },
    }
}

/// Checks the installed WebView2 Runtime before the window is created.
pub fn check_runtime() -> RuntimeCheck {
    classify(installed_version())
}

/// Whether a runtime version string such as `130.0.2849.68` meets the minimum.
pub fn meets_minimum(version: &str) -> bool {
    let major = version
        .trim()
        .split('.')
        .next()
        .and_then(|major| major.parse::<u32>().ok());
    major.is_some_and(|major| major >= MIN_RUNTIME_MAJOR)
}

/// The sentence of the native message.
pub const MISSING_MESSAGE: &str =
    "OpenNote needs Microsoft Edge WebView2 Runtime 130 or later. Open the download page?";

#[cfg(windows)]
fn installed_version() -> Option<String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::GetAvailableCoreWebView2BrowserVersionString;
    use windows::{
        core::{PCWSTR, PWSTR},
        Win32::System::Com::CoTaskMemFree,
    };

    let mut version = PWSTR::null();
    // SAFETY: a null folder means the installed Evergreen runtime, and `version` is a local that receives a
    // string this function owns and frees with `CoTaskMemFree`.
    unsafe {
        GetAvailableCoreWebView2BrowserVersionString(PCWSTR::null(), &mut version).ok()?;
        let text = version.to_string().ok();
        CoTaskMemFree(Some(version.0.cast_const().cast()));
        text
    }
}

#[cfg(not(windows))]
fn installed_version() -> Option<String> {
    Some(format!("{MIN_RUNTIME_MAJOR}.0.0.0"))
}

/// Tells the person what is wrong, and opens Microsoft's page if they say yes. Does nothing for a supported runtime.
#[cfg(windows)]
pub fn show_runtime_message(check: &RuntimeCheck) {
    use windows::{
        core::{w, HSTRING},
        Win32::{
            Foundation::HWND,
            UI::{
                Shell::ShellExecuteW,
                WindowsAndMessaging::{MessageBoxW, IDYES, MB_ICONWARNING, MB_YESNO, SW_SHOWNORMAL},
            },
        },
    };

    if matches!(check, RuntimeCheck::Supported { .. }) {
        return;
    }
    let text = match check.version() {
        Some(version) => format!("{MISSING_MESSAGE}\n\nInstalled version: {version}"),
        None => MISSING_MESSAGE.to_owned(),
    };
    // SAFETY: both calls take NUL-terminated strings that outlive them, and no owner window.
    unsafe {
        let answer = MessageBoxW(None, &HSTRING::from(text), w!("OpenNote"), MB_YESNO | MB_ICONWARNING);
        if answer == IDYES {
            ShellExecuteW(
                Some(HWND::default()),
                w!("open"),
                &HSTRING::from(DOWNLOAD_PAGE),
                None,
                None,
                SW_SHOWNORMAL,
            );
        }
    }
}

#[cfg(not(windows))]
pub fn show_runtime_message(_check: &RuntimeCheck) {}

/// Tells the person the main window couldn't be made, with the reason under the sentence.
#[cfg(windows)]
pub fn show_no_window_message(reason: &str) {
    use windows::{
        core::{w, HSTRING},
        Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK},
    };

    let text = format!("{}\n\n{reason}", super::NO_WINDOW_MESSAGE);
    // SAFETY: both strings are NUL-terminated and outlive the call, and there is no owner window.
    let _ = unsafe { MessageBoxW(None, &HSTRING::from(text), w!("OpenNote"), MB_OK | MB_ICONERROR) };
}

/// Other systems log the reason only ([`super::create`] does that).
#[cfg(not(windows))]
pub fn show_no_window_message(_reason: &str) {}

/// Sets WebView2's settings for the main window (section 8.6). Development builds keep DevTools and the
/// accelerator keys, so the inspector and reload still work there.
#[cfg(windows)]
pub fn configure(window: &WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Settings, ICoreWebView2Settings3, ICoreWebView2Settings5, ICoreWebView2Settings6,
    };
    use windows::core::Interface;

    let release = !cfg!(debug_assertions);
    let result = window.with_webview(move |webview| {
        // SAFETY: the controller and its settings are live COM objects owned by the window, and this closure runs
        // on the main thread that created them.
        let outcome = unsafe {
            (|| -> windows::core::Result<()> {
                let settings: ICoreWebView2Settings = webview.controller().CoreWebView2()?.Settings()?;
                settings.SetIsZoomControlEnabled(false)?;
                settings.SetIsStatusBarEnabled(false)?;
                settings.SetAreDevToolsEnabled(!release)?;
                settings
                    .cast::<ICoreWebView2Settings3>()?
                    .SetAreBrowserAcceleratorKeysEnabled(!release)?;
                settings
                    .cast::<ICoreWebView2Settings5>()?
                    .SetIsPinchZoomEnabled(false)?;
                settings
                    .cast::<ICoreWebView2Settings6>()?
                    .SetIsSwipeNavigationEnabled(false)?;
                Ok(())
            })()
        };
        if let Err(error) = outcome {
            log::warn!("Couldn't set the WebView2 settings: {error}");
        }
    });
    if let Err(error) = result {
        log::warn!("Couldn't reach WebView2 to set its settings: {error}");
    }
}

#[cfg(not(windows))]
pub fn configure(_window: &WebviewWindow) {}

/// Calls `run` when WebView2 reports that the page is gone: its render process or the browser process exited,
/// or the page stopped responding. A failed helper process, such as the GPU process, leaves the page in place.
#[cfg(windows)]
pub fn on_page_lost(window: &WebviewWindow, run: impl Fn() + Send + 'static) {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
        },
        ProcessFailedEventHandler,
    };

    let lost = [
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
    ];
    let result = window.with_webview(move |webview| {
        let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            if let Some(args) = args {
                // SAFETY: the event's arguments are a live COM object for the length of this call.
                unsafe { args.ProcessFailedKind(&mut kind)? };
                if lost.contains(&kind) {
                    log::warn!("The page's WebView2 process failed (kind {}).", kind.0);
                    run();
                }
            }
            Ok(())
        }));
        let mut token = 0i64;
        // SAFETY: the controller is a live COM object owned by the window, and this closure runs on the main thread
        // that created it. WebView2 keeps the handler for as long as the page lives.
        let outcome = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.add_ProcessFailed(&handler, &mut token))
        };
        if let Err(error) = outcome {
            log::warn!("Couldn't listen for WebView2 process failures: {error}");
        }
    });
    if let Err(error) = result {
        log::warn!("Couldn't reach WebView2 to listen for process failures: {error}");
    }
}

#[cfg(not(windows))]
pub fn on_page_lost(_window: &WebviewWindow, _run: impl Fn() + Send + 'static) {}

/// What wry gives WebView2 when an app gives it no arguments: the features that turn off the "mini menu" and
/// SmartScreen, and the autoplay policy. Arguments passed through Tauri replace these, so the app's own list
/// starts from them.
const WRY_DISABLED_FEATURES: &str = "msWebOOUI,msPdfOOUI,msSmartScreenProtection";
const WRY_AUTOPLAY: &str = "--autoplay-policy=no-user-gesture-required";

/// Browser features that reach the network on their own: translation, address suggestions, optimization hints,
/// the certificate list update, cast discovery, and the network time check. Chromium reads only one
/// `--disable-features` switch, so they join wry's list.
const QUIET_DISABLED_FEATURES: [&str; 6] = [
    "AutofillServerCommunication",
    "CertificateTransparencyComponentUpdater",
    "MediaRouter",
    "NetworkTimeServiceQuerying",
    "OptimizationHints",
    "Translate",
];

/// Switches that stop the WebView2 browser process from calling out in the background. Its network service kept
/// a TLS connection to a Microsoft host open from launch, even with Work offline on (walk 12, T2-E04-2).
/// Background networking covers the experiment and configuration fetch and the safe browsing lists. Component
/// updates fetch new runtime parts, domain reliability sends failure reports, and pings follow links. The page
/// needs none of them. The browser process starts once per run and can't change its switches later, so they are
/// off in every run, which keeps them off while Work offline is on.
const QUIET_SWITCHES: [&str; 5] = [
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-domain-reliability",
    "--disable-sync",
    "--no-pings",
];

/// The browser arguments every OpenNote window passes to WebView2. `requested` is what a WebDriver asked for, in
/// a `test-endpoints` build. msedgedriver asks for the debugging port it needs in
/// `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`. WebView2 leaves that variable out of the command line when the app
/// passes arguments of its own, so it goes on the end of the app's list.
pub fn browser_args(requested: Option<&str>) -> String {
    let features = QUIET_DISABLED_FEATURES.join(",");
    let mut args = format!(
        "{} --disable-features={WRY_DISABLED_FEATURES},{features} {WRY_AUTOPLAY}",
        QUIET_SWITCHES.join(" ")
    );
    if let Some(requested) = requested.map(str::trim).filter(|r| !r.is_empty()) {
        args.push(' ');
        args.push_str(requested);
    }
    args
}

/// Gives a window the browser arguments of [`browser_args`]. WebView2 creates one environment for a user data
/// folder and refuses a second window of the process, with a different set of arguments, for the same folder. So
/// every window that shares the folder, the main, quick capture, page, and tool windows, takes the arguments
/// through here, or it is never created and its command fails. Only a `test-endpoints` build adds what a WebDriver
/// asked for.
pub fn with_driver_args<'a, R: tauri::Runtime, M: tauri::Manager<R>>(
    builder: tauri::WebviewWindowBuilder<'a, R, M>,
) -> tauri::WebviewWindowBuilder<'a, R, M> {
    #[cfg(feature = "test-endpoints")]
    let requested = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").ok();
    #[cfg(not(feature = "test-endpoints"))]
    let requested: Option<String> = None;
    #[cfg(windows)]
    {
        builder.additional_browser_args(&browser_args(requested.as_deref()))
    }
    #[cfg(not(windows))]
    {
        let _ = requested;
        builder
    }
}

/// A builder for a window that shares the main window's user data folder, with the browser arguments of
/// [`with_driver_args`]. The print window of a PDF export takes this, so a build driven by WebDriver can print.
pub fn new_window<'a, R: tauri::Runtime, M: tauri::Manager<R>>(
    manager: &'a M,
    label: &str,
    url: tauri::WebviewUrl,
) -> tauri::WebviewWindowBuilder<'a, R, M> {
    with_driver_args(tauri::WebviewWindowBuilder::new(manager, label, url))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_the_major_version() {
        assert!(meets_minimum("130.0.2849.68"));
        assert!(meets_minimum("141.0.3537.57"));
        assert!(!meets_minimum("129.0.2792.89"));
        assert!(!meets_minimum(""));
        assert!(!meets_minimum("unknown"));
    }

    #[test]
    fn judges_the_installed_version() {
        assert_eq!(classify(None), RuntimeCheck::Missing);
        assert_eq!(classify(Some("  ".into())), RuntimeCheck::Missing);
        assert_eq!(
            classify(Some("129.0.1".into())),
            RuntimeCheck::TooOld {
                version: "129.0.1".into()
            }
        );
        let supported = classify(Some("141.0.3537.57".into()));
        assert_eq!(supported.version(), Some("141.0.3537.57"));
        assert!(matches!(supported, RuntimeCheck::Supported { .. }));
    }

    #[test]
    fn adds_the_arguments_a_webdriver_asks_for_after_the_apps_own() {
        assert_eq!(browser_args(Some("  ")), browser_args(None));
        let args = browser_args(Some(" --remote-debugging-port=0 "));
        assert!(args.starts_with(&browser_args(None)));
        assert!(args.ends_with(" --remote-debugging-port=0"));
    }

    /// The WebView2 browser process must not call out on its own (walk 12, T2-E04-2). The real check is netstat on
    /// the built exe; this pins the launch arguments that make it so.
    #[test]
    fn the_browser_process_starts_with_its_background_networking_off() {
        let args = browser_args(None);
        let switches: Vec<&str> = args.split(' ').collect();
        for switch in [
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-domain-reliability",
            "--disable-sync",
            "--no-pings",
            "--autoplay-policy=no-user-gesture-required",
        ] {
            assert!(switches.contains(&switch), "{switch} in {args}");
        }
        // Chromium reads one --disable-features switch, so wry's features and the app's share it.
        let features: Vec<&str> = switches
            .iter()
            .filter(|s| s.starts_with("--disable-features="))
            .copied()
            .collect();
        assert_eq!(features.len(), 1, "{args}");
        let list: Vec<&str> = features[0]["--disable-features=".len()..].split(',').collect();
        for feature in [
            "msWebOOUI",
            "msPdfOOUI",
            "msSmartScreenProtection",
            "OptimizationHints",
            "Translate",
        ] {
            assert!(list.contains(&feature), "{feature} in {args}");
        }
        assert!(list.iter().all(|f| !f.is_empty()), "{args}");
    }

    #[cfg(windows)]
    #[test]
    fn asks_this_machine_for_its_runtime() {
        // The runtime is installed where the tests run, and Tauri's own tests need it.
        assert!(matches!(check_runtime(), RuntimeCheck::Supported { .. }));
    }
}
