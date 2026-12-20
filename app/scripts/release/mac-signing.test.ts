// @vitest-environment node
// Apple silicon calls an unsigned app damaged, and offers no Open Anyway. So the Mac app is signed ad hoc until the
// owner adds the Developer ID, and the release build checks the signature of the app in the dmg (RELEASING.md).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..', '..');
const WORKFLOW = readFileSync(join(root, '.github', 'workflows', 'release.yml'), 'utf8');
const steps = WORKFLOW.split(/^ {6}- /m);
const place = (title: string) => steps.findIndex((step) => /^ *name: (.+)$/m.exec(step)?.[1] === title);

describe('the Mac app', () => {
  it('is signed ad hoc, which APPLE_SIGNING_IDENTITY replaces with the Developer ID', () => {
    const config = readFileSync(join(root, 'app', 'src-tauri', 'tauri.macos.conf.json'), 'utf8');
    expect(JSON.parse(config).bundle.macOS.signingIdentity).toBe('-');
  });

  it('has its signature checked in the dmg before the build reports the hash', () => {
    const check = place('Check that the Mac app is signed');
    const step = steps[check] ?? '';
    expect(step).toContain("if: runner.os == 'macOS'");
    expect(step).toContain('codesign --verify --deep --strict');
    // A linker signature covers one program, and seals none of the app's resources.
    expect(step).toContain("grep -q '^Sealed Resources version='");
    expect(check).toBeGreaterThan(place('Collect the dmg or the AppImage'));
    expect(check).toBeLessThan(place('Report the hash of the exe'));
  });
});
