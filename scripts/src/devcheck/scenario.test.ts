import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SETTINGS_SECTION_IDS } from './scenario';

describe('ui.openSettings ids', () => {
  // scripts/ never imports app source, so the app's list is read as text: a section added, renamed or
  // moved there without the same change here fails before a scenario taps a header that isn't there.
  it('match the Settings page’s sections, in page order', () => {
    const src = readFileSync(
      new URL('../../../app/src/pages/Settings/SettingsSection.tsx', import.meta.url),
      'utf8',
    );
    const list = /export const SETTINGS_SECTIONS = \[([^\]]*)\] as const/.exec(src)?.[1];
    expect(list, 'SETTINGS_SECTIONS not found in SettingsSection.tsx').toBeDefined();
    const ids = [...list!.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
    expect(ids).toEqual([...SETTINGS_SECTION_IDS]);
  });
});
