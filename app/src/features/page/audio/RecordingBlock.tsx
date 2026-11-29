// The recording on the page (Phase 9): a card with the recording bar while it records, and the player once it
// has stopped. The player opens the audio on the first press of Play, not when the page opens, so a page with
// several recordings doesn't open an output device for each.
import { FastForwardIcon } from '@phosphor-icons/react/dist/csr/FastForward';
import { FlagIcon } from '@phosphor-icons/react/dist/csr/Flag';
import { PauseIcon } from '@phosphor-icons/react/dist/csr/Pause';
import { PlayIcon } from '@phosphor-icons/react/dist/csr/Play';
import { RewindIcon } from '@phosphor-icons/react/dist/csr/Rewind';
import { StopIcon } from '@phosphor-icons/react/dist/csr/Stop';
import { XIcon } from '@phosphor-icons/react/dist/csr/X';
import { useId } from 'react';
import { useFlag } from '../../../app/flags';
import { executeCommand } from '../../../commands/registry';
import type { PlaybackStatus, RecordingEntry } from '../../../core/audio';
import { audioIsRemoved, enhancedTracks, Flags, listensEnhanced } from '../../../core/audio';
import type { BlockJson } from '../../../services/pages/types';
import { useStore } from '../../../state/store';
import { t } from '../../../strings/t';
import { Button, IconButton, Switch } from '../../../ui';
import audioStyles from './audio.module.css';
import styles from './block.module.css';
import { activeNs, recordingIdOf } from './blocks';
import { deleteRecovered } from './deleteRecovered';
import { nameOf, positionOfCapture } from './entry';
import { holdHint, recordingEntries, recoveryHolds } from './entries';
import { addFlag, removeFlag } from './flagEdits';
import { clock, clockNs, lengthNs } from './format';
import { Meter, Wave } from './Meter';
import { MoreMenu } from './MoreMenu';
import { captureNow, openFor, playbackUi, seek, setSkipSilence, setSpeed } from './playback';
import { isRunning, recordingUi } from './state';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];

function LiveBar() {
  const ui = useStore(recordingUi, (state) => state);
  const flags = useFlag('audio.flags');
  const paused = ui.phase === 'paused';
  const run = (id: 'audio.pause' | 'audio.flag' | 'audio.stop') => () =>
    void executeCommand(id, undefined, 'commandBar');
  return (
    <div className={styles.live} data-testid="recording-bar">
      <div className={styles.liveTop}>
        <span className={audioStyles.dot} data-live={!paused} aria-hidden="true" />
        <strong className={styles.time}>{clock(ui.elapsedMs)}</strong>
        <span className={styles.source} translate="no">
          {ui.source}
        </span>
        <span className={styles.spacer} />
        <IconButton
          label={t(paused ? 'audio.commands.resume' : 'audio.commands.pause')}
          icon={paused ? PlayIcon : PauseIcon}
          command="audio.pause"
          onPress={run('audio.pause')}
        />
        {flags && (
          <IconButton
            label={t('audio.commands.flag')}
            icon={FlagIcon}
            command="audio.flag"
            onPress={run('audio.flag')}
          />
        )}
        <IconButton label={t('audio.commands.stop')} icon={StopIcon} command="audio.stop" onPress={run('audio.stop')} />
      </div>
      <Wave state={ui.meters.microphone} paused={paused} />
      <Meter state={ui.meters.microphone} label={t('audio.indicator.meter')} />
      <p className={styles.hint}>{t('audio.block.liveHint')}</p>
    </div>
  );
}

function FlagList({ pageId, block, entry }: { pageId: string; block: string; entry: RecordingEntry }) {
  const list = Flags.fromEntries([entry]).list(entry.id);
  if (list.length === 0) return null;
  return (
    <ul className={styles.flags} aria-label={t('audio.block.flags')}>
      {list.map((flag) => {
        const time = clockNs(positionOfCapture(entry, flag.captureNs));
        return (
          <li key={flag.id} className={styles.flag}>
            <FlagIcon aria-hidden="true" />
            <span>{flag.label ? `${time} ${flag.label}` : time}</span>
            <IconButton
              label={t('audio.block.flagRemove', { time })}
              icon={XIcon}
              onPress={() => void removeFlag(pageId, block, entry, flag.id)}
            />
          </li>
        );
      })}
    </ul>
  );
}

/** What the controls of one recording share: whether it is the one that plays, where it is, and how to act on it. */
interface Open {
  mine: boolean;
  status: PlaybackStatus | null;
  error: string | null;
  total: number;
  position: number;
  playing: boolean;
  /** Opens the recording's audio if it isn't open, then does the action. */
  whenOpen(action: () => Promise<unknown>): Promise<void>;
  command(id: 'audio.play' | 'audio.skipBack' | 'audio.skipForward'): void;
}

function useOpen(block: BlockJson, entry: RecordingEntry, pageId: string): Open {
  const play = useStore(playbackUi, (state) => state);
  const mine = play.block === block.id;
  const status = mine ? play.status : null;
  const total = status?.durationNs ?? activeNs(entry);
  const whenOpen = async (action: () => Promise<unknown>) => {
    if ((mine && play.error === null) || (await openFor(block, pageId))) await action();
  };
  return {
    mine,
    status,
    error: mine ? play.error : null,
    total,
    position: Math.min(status?.positionNs ?? 0, total),
    playing: status?.state === 'playing',
    whenOpen,
    command: (id) => void whenOpen(() => executeCommand(id, undefined, 'commandBar')),
  };
}

function Transport({ open }: { open: Open }) {
  const sliderId = useId();
  const { total, position } = open;
  return (
    <>
      <IconButton
        label={t(open.playing ? 'audio.block.pause' : 'audio.block.play')}
        icon={open.playing ? PauseIcon : PlayIcon}
        command="audio.play"
        onPress={() => open.command('audio.play')}
      />
      <IconButton
        label={t('audio.block.skipBack')}
        icon={RewindIcon}
        command="audio.skipBack"
        onPress={() => open.command('audio.skipBack')}
      />
      <IconButton
        label={t('audio.block.skipForward')}
        icon={FastForwardIcon}
        command="audio.skipForward"
        onPress={() => open.command('audio.skipForward')}
      />
      <label className={styles.sliderLabel} htmlFor={sliderId}>
        {t('audio.block.position')}
      </label>
      <input
        id={sliderId}
        className={styles.slider}
        type="range"
        min={0}
        max={Math.max(total, 1)}
        step={100_000_000}
        value={position}
        aria-valuetext={t('audio.block.positionText', { position: clockNs(position), total: lengthNs(total) })}
        onChange={(event) => {
          const to = Number(event.target.value);
          void open.whenOpen(() => seek(to));
        }}
        onKeyDown={(event) => {
          // A key moves by seconds, not by the slider's fine step: arrows 5 s, Page Up, and Page Down 30 s.
          const keys: Record<string, number> = {
            ArrowRight: 5,
            ArrowUp: 5,
            ArrowLeft: -5,
            ArrowDown: -5,
            PageUp: 30,
            PageDown: -30,
          };
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          // Home and End go to the ends. The browser's own End stops at the last whole step, short of the end.
          const ends: Record<string, number> = { Home: 0, End: total };
          const end = ends[event.key];
          const seconds = keys[event.key];
          if (end === undefined && seconds === undefined) return;
          event.preventDefault();
          event.stopPropagation();
          const to = end ?? Math.min(Math.max(position + (seconds ?? 0) * 1e9, 0), total);
          void open.whenOpen(() => seek(to));
        }}
      />
      <span className={styles.time} aria-hidden="true">
        {position >= total ? lengthNs(total) : clockNs(position)} / {lengthNs(total)}
      </span>
    </>
  );
}

function Extras(props: { open: Open; block: BlockJson; entry: RecordingEntry; pageId: string }) {
  const { open, block, entry, pageId } = props;
  const flags = useFlag('audio.flags');
  return (
    <>
      <select
        className={`${audioStyles.select} ${styles.speed}`}
        aria-label={t('audio.block.speed')}
        value={open.status?.speed ?? 1}
        onChange={(event) => {
          const speed = Number(event.target.value);
          void open.whenOpen(() => setSpeed(speed));
        }}
      >
        {SPEEDS.map((speed) => (
          <option key={speed} value={speed}>
            {t('audio.block.speedValue', { speed })}
          </option>
        ))}
      </select>
      {flags && (
        <IconButton
          label={t('audio.block.flag')}
          icon={FlagIcon}
          command="audio.flag"
          disabled={!open.mine}
          onPress={() => {
            const captureNs = open.mine ? captureNow() : null;
            if (captureNs !== null) void addFlag(pageId, block.id, entry, captureNs, open.position);
          }}
        />
      )}
      <MoreMenu block={block} entry={entry} pageId={pageId} position={open.position} total={open.total} />
    </>
  );
}

/** Chooses between the original voice and the enhanced copy while listening. */
function EnhancedSwitch({ block, entry, pageId }: { block: BlockJson; entry: RecordingEntry; pageId: string }) {
  const enhance = useFlag('audio.enhance');
  if (!enhance || enhancedTracks(entry).length === 0) return null;
  return (
    <Switch
      label={t('audioMore.enhance.switch')}
      checked={listensEnhanced(entry)}
      onChange={(on) =>
        void import('./enhance').then((module) =>
          module.chooseAudio(block, pageId, entry, { listen: on ? 'enhanced' : 'original' }),
        )
      }
    />
  );
}

interface PlayerProps {
  block: BlockJson;
  entry: RecordingEntry;
  pageId: string;
  /** The name of a track file that is gone from this PC. */
  missing: string | null;
}

function Player({ block, entry, pageId, missing }: PlayerProps) {
  const open = useOpen(block, entry, pageId);
  if (audioIsRemoved(entry)) {
    return (
      <div className={styles.player}>
        <p className={styles.hint}>{t('audioMore.storage.removedNote')}</p>
        <FlagList pageId={pageId} block={block.id} entry={entry} />
      </div>
    );
  }
  const name = nameOf(entry);
  return (
    <div className={styles.player}>
      {name && <strong className={styles.name}>{name}</strong>}
      <div className={styles.controls}>
        <Transport open={open} />
        <Extras open={open} block={block} entry={entry} pageId={pageId} />
      </div>
      <div className={styles.options}>
        <Switch
          label={t('audio.block.skipSilence')}
          checked={open.status?.skipSilence ?? false}
          onChange={(on) => void open.whenOpen(() => setSkipSilence(on))}
        />
        <EnhancedSwitch block={block} entry={entry} pageId={pageId} />
      </div>
      <FlagList pageId={pageId} block={block.id} entry={entry} />
      {missing && (
        <p className={styles.problem} data-testid="recording-missing">
          {t('audio.block.fileMissing', { name: missing })}
        </p>
      )}
      {open.error && (
        <p role="alert" className={styles.problem}>
          {t('audio.block.failed', { message: open.error })}
        </p>
      )}
      {entry.state === 'recovered' && (
        <div className={styles.recovered}>
          <p className={styles.hint}>{t('audio.block.recovered', { time: clock(activeNs(entry) / 1e6) })}</p>
          {/* A real button, so a keyboard reaches it with Tab and a pointer with a click (walk 12 T4-E06-4). */}
          <Button variant="secondary" onClick={() => void deleteRecovered(block, entry)}>
            {t('audio.delete.action')}
          </Button>
        </div>
      )}
    </div>
  );
}

export function RecordingBlockView({
  block,
  pageId,
  missing = null,
}: {
  block: BlockJson;
  pageId: string;
  missing?: string | null;
}) {
  const ui = useStore(recordingUi, (state) => state);
  const entry = useStore(recordingEntries, (held) => held.get(recordingIdOf(block) ?? ''));
  const hold = useStore(recoveryHolds, (held) => held.get(recordingIdOf(block) ?? ''));
  if (!entry) return <p className={styles.problem}>{t('audio.block.unavailable')}</p>;
  if (ui.block === block.id && isRunning(ui)) return <LiveBar />;
  if (entry.state === 'recording') return <p className={styles.hint}>{t(holdHint(hold))}</p>;
  return <Player block={block} entry={entry} pageId={pageId} missing={missing} />;
}
