// Start-up for the diagnostics feature (docs/HARDENING.md). It reads what the host kept: the privacy choices, the
// consent, and how the last sessions ended. If the last two sessions both ended in a crash, it shows the safe start
// offer before the notebook opens. Later, and only when nothing else is in the way, it shows the consent screen once.

import { isEnabled } from '../../app/flags';
import { getLocation, onNavigate } from '../../app/location';
import type { Platform } from '../../platform/types';
import { t } from '../../strings/t';
import { showToast } from '../../ui';
import { prompt } from './consent';
import { openSafeStart } from './safeStart';
import { consentStore, privacyStore, refreshPrivacy, safeModeStore } from './runtime';
import type { Startup } from './types';

/** What start-up assumes when the host can't say: a normal start after a clean session. */
const NORMAL_START: Startup = {
  report: { previous: 'clean', crashesInARow: 0, offerSafeMode: false, previousWasSafe: false },
  safeMode: false,
  stats: { sessions: 0, clean: 0, crashed: 0 },
};

/** How long after start the consent screen waits, so it never competes with the first paint. */
const CONSENT_DELAY_MS = 1200;
/** The consent screen takes the keys, so it also waits until nothing has been typed for this long. */
const TYPING_PAUSE_MS = 5000;

/**
 * Offers safe mode when the last two starts crashed. Resolves when the person has chosen, or at once when there
 * is nothing to offer. Call it after the commands are configured and before the first screen renders. Only the
 * main window offers it (`offer`): a window opened beside it (a page, quick capture, a tool) starts in whichever
 * mode the main window's choice set, and never asks again.
 */
export async function offerSafeStart(platform: Platform, { offer = true }: { offer?: boolean } = {}): Promise<void> {
  if (!isEnabled('diagnostics.safeStart')) return;
  const startup: Startup = await platform.diagnostics.startup().catch(() => NORMAL_START);
  safeModeStore.set(startup.safeMode);
  if (!offer) return;
  const flow = openSafeStart(startup.report);
  if (!flow) return;
  // The window may still be hidden, and the offer needs it.
  platform.lifecycle.firstPaint();
  const { mountSafeStart } = await import('./dialogs');
  const choice = await mountSafeStart(flow);
  if (choice !== 'safe') return;
  try {
    await platform.diagnostics.enterSafeMode();
    safeModeStore.set(true);
  } catch {
    // The offer was not taken up, so this session runs normally.
  }
}

/**
 * Tells the person once when the host found the privacy file damaged and reset it with Work offline on, so the
 * reset is never silent (walk 12, T1-E01-2). Returns whether it told them.
 */
export function noticePrivacyReset(): boolean {
  if (!privacyStore.get().reset) return false;
  showToast({
    message: t('diagnostics.privacy.resetNotice'),
    tone: 'danger',
    action: {
      label: t('diagnostics.privacy.chipSettings'),
      run: () => void import('./openers').then(({ openPrivacy }) => openPrivacy()),
    },
  });
  return true;
}

/**
 * Fills the stores, and asks for consent once on the beta channel when the person has not been asked. Only the
 * main window asks (`askConsent`), so a window opened beside it never shows the consent screen a second time.
 */
export function installDiagnostics(
  platform: Platform,
  { askConsent = true }: { askConsent?: boolean } = {},
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopNavigation = () => {};
  let typed = -TYPING_PAUSE_MS;
  const noteTyping = () => void (typed = Date.now());
  // Input, too: dictation and an input method type without a key.
  const typing = ['keydown', 'input'] as const;
  typing.forEach((type) => window.addEventListener(type, noteTyping, true));
  const stopListening = () => typing.forEach((type) => window.removeEventListener(type, noteTyping, true));
  const askWhenClear = () => {
    if (stopped || !isEnabled('diagnostics.crashReports')) return;
    const reason = prompt(consentStore.get());
    if (reason === 'none') return;
    const view = getLocation().view;
    if (view === 'setup') return;
    const wait = typed + TYPING_PAUSE_MS - Date.now();
    if (wait > 0) {
      clearTimeout(timer);
      timer = setTimeout(askWhenClear, wait);
      return;
    }
    stopListening();
    void import('./openers').then(({ showConsent }) => showConsent(reason === 'first' ? 'first' : 'reworded'));
    stopNavigation();
  };
  void refreshPrivacy(platform.diagnostics).then(() => {
    if (stopped || !askConsent) return;
    noticePrivacyReset();
    if (platform.boot.channel !== 'beta') return;
    // Setup may be showing; the screen waits until it is gone.
    stopNavigation = onNavigate(() => {
      clearTimeout(timer);
      timer = setTimeout(askWhenClear, CONSENT_DELAY_MS);
    });
    timer = setTimeout(askWhenClear, CONSENT_DELAY_MS);
  });
  return () => {
    stopped = true;
    clearTimeout(timer);
    stopNavigation();
    stopListening();
  };
}
