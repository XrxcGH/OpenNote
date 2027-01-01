//! The worker thread (ARCHITECTURE.md sections 18.4 and 18.5). It runs in Windows background mode, checks on the
//! schedule and on request, downloads and verifies updates, and follows the install choice. It wakes at least
//! once a minute, so a check that fell due while the PC slept runs soon after it wakes.

use std::{
    cell::Cell,
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::{Duration, Instant, SystemTime},
};

use opennote_updater::{
    config::Channel,
    policy,
    schedule::{random_jitter, Scheduler},
    time, CheckOutcome, FetchError, NetworkCost, Offer, UpdateError,
};
use semver::Version;

use super::{
    service::{Message, Service},
    system, ErrorCode, PreviousInfo, UpdaterPhase,
};
use crate::settings::schema::{InstallPolicy, Settings, UpdateChannel};

/// How often a download reports its progress to the interface.
const PROGRESS_EVERY: Duration = Duration::from_millis(250);

/// The flag that makes automatic mode wait for an unmetered network (section 18.4).
const METERED_FLAG: &str = crate::platform_flags::UPDATES_METERED;

/// The flag that lets a download that stopped partway continue where it stopped.
const RESUME_FLAG: &str = crate::platform_flags::UPDATES_RESUME;

/// Who asked for a check. Scheduled checks skip quietly when offline; a person sees why a check failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trigger {
    Schedule,
    Person,
}

pub fn run(service: &Service, receiver: &Receiver<Message>) {
    system::enter_background_mode();
    restore(service);
    let mut scheduler = Scheduler::new();
    let mut started = false;
    let mut channel = service.settings().updates.channel;
    loop {
        let wait = scheduler.sleep_for(SystemTime::now());
        match receiver.recv_timeout(wait) {
            Ok(Message::Start) => {
                started = true;
                if service.channel_moved() {
                    forget_backoff(service);
                }
                plan(service, &mut scheduler);
            }
            Ok(Message::Check) => check(service, &mut scheduler, Trigger::Person),
            Ok(Message::Download) => download_offer(service),
            Ok(Message::SettingsChanged) => settings_changed(service, &mut scheduler, started, &mut channel),
            Err(RecvTimeoutError::Timeout) if scheduler.is_due(SystemTime::now()) => {
                check(service, &mut scheduler, Trigger::Schedule);
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
    }
}

fn skipped(settings: &Settings) -> Option<Version> {
    settings
        .updates
        .skipped_version
        .as_deref()
        .and_then(|text| Version::parse(text).ok())
}

/// At start: a staged update that still verifies is ready at once, and the previous copy's hash is checked.
fn restore(service: &Service) {
    let Some(updater) = service.updater() else {
        return;
    };
    let previous = updater.previous().map(|previous| PreviousInfo {
        version: previous.version.to_string(),
        available: true,
    });
    let damaged = || {
        updater.previous_version_unchecked().map(|version| PreviousInfo {
            version: version.to_string(),
            available: false,
        })
    };
    service.shared().previous = previous.or_else(damaged);
    if let Some(staged) = updater.staged(skipped(&service.settings()).as_ref()) {
        let ready = UpdaterPhase::Ready {
            version: staged.version.to_string(),
            notes: staged.notes,
            blocked_by: None,
        };
        service.shared().phase = Some(ready);
    }
    service.publish();
}

/// Automatic checks start at the first `app_ready`, unless the person only checks by hand.
fn plan(service: &Service, scheduler: &mut Scheduler) {
    if service.settings().updates.install == InstallPolicy::Manual {
        scheduler.stop();
        return;
    }
    let backoff = service
        .updater()
        .and_then(|updater| updater.state().backoff_until)
        .and_then(|text| time::parse(&text));
    scheduler.start(SystemTime::now(), backoff);
}

fn is_ready(phase: Option<&UpdaterPhase>) -> bool {
    matches!(phase, Some(UpdaterPhase::Ready { .. }))
}

pub fn check(service: &Service, scheduler: &mut Scheduler, trigger: Trigger) {
    let Some(updater) = service.updater() else {
        return;
    };
    let settings = service.settings();
    let before = service.shared().phase.clone();
    if crate::hardening::offline() {
        // Work offline: no request is made. A scheduled check waits quietly; a person is told why nothing happened.
        failed(service, &UpdateError::Fetch(FetchError::Offline), trigger, before, None);
        if trigger == Trigger::Schedule {
            scheduler.failed(SystemTime::now());
        }
        return;
    }
    // A ready update stays ready while a scheduled check runs.
    if trigger == Trigger::Person || !is_ready(before.as_ref()) {
        service.set_phase(Some(UpdaterPhase::Checking));
    }
    let now = SystemTime::now();
    let result = updater.check(skipped(&settings).as_ref());
    let backoff_until = match &result {
        Ok(_) => {
            scheduler.succeeded(now, random_jitter());
            None
        }
        Err(_) => scheduler.failed(now).map(time::format),
    };
    let saved = updater.change_state(|state| state.backoff_until = backoff_until.clone());
    if let Err(error) = saved {
        log::warn!("Couldn't save the update back-off: {error}");
    }
    service.shared().last_check = updater.state().last_check;
    match result {
        Ok(outcome) => offered(service, outcome, &settings, before),
        Err(error) => failed(service, &error, trigger, before, backoff_until),
    }
}

/// Shows why a check failed, except that a scheduled check skips quietly when offline, and a ready update stays
/// ready.
fn failed(
    service: &Service,
    error: &UpdateError,
    trigger: Trigger,
    before: Option<UpdaterPhase>,
    retry: Option<String>,
) {
    log::warn!("The update check failed: {error}");
    let offline = matches!(error, UpdateError::Fetch(FetchError::Offline));
    if trigger == Trigger::Schedule && (offline || is_ready(before.as_ref())) {
        service.set_phase(before);
        return;
    }
    service.set_phase(Some(UpdaterPhase::Error {
        code: ErrorCode::from_code(error.code()),
        retry_at: retry,
    }));
}

fn offered(service: &Service, outcome: CheckOutcome, settings: &Settings, before: Option<UpdaterPhase>) {
    let offer = match outcome {
        CheckOutcome::Available(offer) => offer,
        CheckOutcome::UpToDate | CheckOutcome::NoUpdateForPlatform => {
            let phase = if is_ready(before.as_ref()) {
                before
            } else {
                Some(UpdaterPhase::UpToDate)
            };
            service.set_phase(phase);
            return;
        }
    };
    if super::phase_version(before.as_ref()) == Some(offer.version.to_string()) && is_ready(before.as_ref()) {
        service.set_phase(before);
        return;
    }
    let waiting = settings.updates.install == InstallPolicy::Auto && must_wait_for_unmetered(settings);
    if settings.updates.install == InstallPolicy::Auto && !waiting {
        download(service, offer);
        return;
    }
    service.shared().phase = Some(available(&offer, waiting));
    service.shared().offer = Some(offer);
    service.publish();
}

fn available(offer: &Offer, waiting_for_unmetered: bool) -> UpdaterPhase {
    UpdaterPhase::Available {
        version: offer.version.to_string(),
        notes: offer.notes.clone(),
        size: offer.size,
        waiting_for_unmetered,
    }
}

/// Behind `updates.meteredCheck`, automatic mode waits for a network without a data limit.
fn must_wait_for_unmetered(settings: &Settings) -> bool {
    crate::platform_flags::is_on_now(METERED_FLAG, &settings.experimental.flags)
        && system::WindowsNetworkCost.is_metered()
}

/// Downloads the version the last check offered, after the person chose Download.
fn download_offer(service: &Service) {
    if crate::hardening::offline() {
        log::info!("Ignored Download: Work offline is on.");
        return;
    }
    let offer = service.shared().offer.clone();
    match offer {
        Some(offer) => download(service, offer),
        None => log::info!("Ignored Download: no version is on offer."),
    }
}

fn download(service: &Service, offer: Offer) {
    let Some(updater) = service.updater() else {
        return;
    };
    let version = offer.version.to_string();
    service.set_phase(Some(UpdaterPhase::Downloading {
        version: version.clone(),
        received: 0,
        total: offer.size,
    }));
    let last = Cell::new(Instant::now());
    let progress = |received: u64, total: u64| {
        if received == total {
            service.set_phase(Some(UpdaterPhase::Verifying {
                version: version.clone(),
            }));
        } else if last.get().elapsed() >= PROGRESS_EVERY {
            last.set(Instant::now());
            let phase = UpdaterPhase::Downloading {
                version: version.clone(),
                received,
                total,
            };
            service.set_phase(Some(phase));
        }
    };
    let resume = crate::platform_flags::is_on_now(RESUME_FLAG, &service.settings().experimental.flags);
    match updater.download_resumable(&offer, &progress, resume) {
        Ok(staged) => {
            service.shared().offer = None;
            service.set_phase(Some(UpdaterPhase::Ready {
                version,
                notes: staged.notes,
                blocked_by: None,
            }));
        }
        Err(error) => {
            log::warn!("The update download failed: {error}");
            service.shared().offer = Some(offer);
            let code = ErrorCode::from_code(error.code());
            service.set_phase(Some(UpdaterPhase::Error { code, retry_at: None }));
        }
    }
}

/// Follows a change of the install choice, the channel, or the skipped version. `channel` is the last one seen.
fn settings_changed(service: &Service, scheduler: &mut Scheduler, started: bool, channel: &mut UpdateChannel) {
    let settings = service.settings();
    let manual = settings.updates.install == InstallPolicy::Manual;
    let switched = std::mem::replace(channel, settings.updates.channel) != settings.updates.channel;
    if switched {
        forget_backoff(service);
        drop_other_channel(service, &settings);
    }
    if started && reschedule(scheduler, SystemTime::now(), manual, switched) {
        plan(service, scheduler);
    }
    let mut shared = service.shared();
    let skipped = settings.updates.skipped_version.clone();
    if skipped.is_some() && super::phase_version(shared.phase.as_ref()) == skipped {
        shared.phase = Some(UpdaterPhase::UpToDate);
        shared.offer = None;
    }
    let chose_auto = matches!(
        shared.phase,
        Some(UpdaterPhase::Available {
            waiting_for_unmetered: false,
            ..
        })
    ) && settings.updates.install == InstallPolicy::Auto;
    let offer = shared.offer.clone().filter(|_| chose_auto);
    drop(shared);
    match offer {
        Some(offer) => download(service, offer),
        None => service.publish(),
    }
}

/// Takes back a beta that was offered or staged before the person left the Beta channel.
fn drop_other_channel(service: &Service, settings: &Settings) {
    let Some(updater) = service.updater() else {
        return;
    };
    let was_ready = is_ready(service.shared().phase.as_ref());
    // `staged` deletes a copy the new channel doesn't give out.
    let gone = was_ready && updater.staged(skipped(settings).as_ref()).is_none();
    let mut shared = service.shared();
    let withdrawn = withdraw_offer(&mut shared.offer, updater.config().channel);
    let showed_offer = matches!(
        shared.phase,
        Some(UpdaterPhase::Available { .. } | UpdaterPhase::Error { .. })
    );
    if gone || (withdrawn && showed_offer) {
        shared.phase = Some(UpdaterPhase::UpToDate);
    }
}

/// Clears an offer that `channel` doesn't give out. Returns whether it did.
fn withdraw_offer(offer: &mut Option<Offer>, channel: Channel) -> bool {
    offer
        .take_if(|offer| !policy::on_channel(&offer.version, channel))
        .is_some()
}

/// Drops the saved back-off, which belongs to the old channel, so a restart doesn't wait it out.
fn forget_backoff(service: &Service) {
    let Some(updater) = service.updater() else {
        return;
    };
    if let Err(error) = updater.change_state(|state| state.backoff_until = None) {
        log::warn!("Couldn't clear the update back-off: {error}");
    }
}

/// "Only check when I ask" stops automatic checks, and a new channel checks soon rather than after the old
/// channel's back-off. Returns true when automatic checks still need a plan.
fn reschedule(scheduler: &mut Scheduler, now: SystemTime, manual: bool, switched: bool) -> bool {
    if manual {
        scheduler.stop();
    } else if switched {
        scheduler.check_soon(now);
    }
    !manual && scheduler.next().is_none()
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, UNIX_EPOCH};

    use opennote_updater::schedule::FIRST_CHECK_DELAY;

    use super::*;

    #[test]
    fn leaving_the_beta_channel_withdraws_only_a_beta_offer() {
        let offer = |version: &str| {
            Some(Offer {
                version: Version::parse(version).expect("valid"),
                notes: String::new(),
                url: opennote_updater::fetch::Url::parse("https://updates.test/app.exe").expect("https"),
                size: 1,
                sha256: String::new(),
                signature: String::new(),
            })
        };
        let mut beta = offer("0.5.0-beta.1");
        assert!(!withdraw_offer(&mut beta, Channel::Beta));
        assert!(beta.is_some());
        assert!(withdraw_offer(&mut beta, Channel::Stable));
        assert!(beta.is_none());
        let mut stable = offer("0.5.0");
        assert!(!withdraw_offer(&mut stable, Channel::Stable));
        assert!(stable.is_some());
    }

    #[test]
    fn a_new_channel_checks_soon_even_when_the_old_one_backed_off() {
        let now = UNIX_EPOCH + Duration::from_secs(1_792_000_000);
        let backed_off = now + Duration::from_secs(6 * 60 * 60);
        let mut scheduler = Scheduler::new();
        scheduler.start(now, Some(backed_off));
        assert!(!reschedule(&mut scheduler, now, false, false));
        assert_eq!(scheduler.next(), Some(backed_off));
        assert!(!reschedule(&mut scheduler, now, false, true));
        assert_eq!(scheduler.next(), Some(now + FIRST_CHECK_DELAY));
        assert!(!reschedule(&mut scheduler, now, true, true));
        assert_eq!(scheduler.next(), None);
        assert!(reschedule(&mut scheduler, now, false, false));
    }
}
