// The caption for a start-up dialog that shows before the shell mounts. With the custom frame the shell draws the
// window's title bar, so until it mounts the window would have no name and no Minimize, Maximize or Close (walk 12,
// VA-5). This bar is the same caption in small: the app name, the drag area, and the three caption buttons. It shows
// only when the custom frame is on and no shell title bar exists yet.

import { useState } from 'react';
import { t } from '../../strings/t';
import { CaptionButtons, DragRegion, titleBarDragProps, useCustomFrame } from '../../shell/frame';
import styles from './Diagnostics.module.css';

export function StartupBar() {
  const customFrame = useCustomFrame();
  const [shellHasBar] = useState(() => document.querySelector('[data-title-bar]') !== null);
  if (!customFrame || shellHasBar) return null;
  return (
    <header className={styles.startupBar} data-startup-bar="" {...titleBarDragProps(customFrame)}>
      <span className={styles.startupName}>{t('titleBar.windowTitle.app')}</span>
      <DragRegion />
      <CaptionButtons />
    </header>
  );
}
