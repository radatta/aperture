import { SETTINGS_SECTIONS, writeOpen } from '../pages/Settings/SettingsSection';
import { settingsFlagProblems } from './settingsFlagGuard';

// Settings sections start collapsed. Tests about what a section does open every one first, through the
// shell's own writer; the collapse itself is tested unseeded (SettingsSection.test.tsx). Call it after the
// file's own localStorage.clear().
export function openAllSettingsSections(): void {
  for (const id of SETTINGS_SECTIONS) writeOpen(id, true);
}

// The check itself runs after every test (setup.ts → settingsFlagGuard.ts); call this to assert it mid-test.
export function expectSectionFlagsMatch(root: ParentNode = document): void {
  const problems = settingsFlagProblems(root);
  if (problems) throw new Error(problems);
}
