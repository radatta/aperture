import { SETTINGS_SECTIONS, writeOpen } from '../pages/Settings/SettingsSection';

// Settings sections start collapsed. Tests about what a section does open every one first, through the
// shell's own writer; the collapse itself is tested unseeded (SettingsSection.test.tsx). Call it after the
// file's own localStorage.clear().
export function openAllSettingsSections(): void {
  for (const id of SETTINGS_SECTIONS) writeOpen(id, true);
}

// Every danger or gold line inside a Settings section has a SectionFlag beside it, so it shows in the
// header when the section is closed — and no flag outlives its line. Counts the outermost toned element per
// line (a flag sits beside each); a menu's danger item is an action, not an alert. Run it in a test file's
// afterEach: those run before setup.ts unmounts.
export function expectSectionFlagsMatch(root: ParentNode = document): void {
  for (const button of root.querySelectorAll<HTMLButtonElement>('h2 > button[aria-controls]')) {
    const panel = document.getElementById(button.getAttribute('aria-controls') ?? '');
    if (!panel?.id.startsWith('settings-panel-')) continue;
    const toned = '.text-danger, .text-gold';
    const lines = [...panel.querySelectorAll(toned)].filter(
      (el) => !el.closest('[role="menu"]') && !el.parentElement?.closest(toned),
    );
    const flags = Number(button.dataset.flags ?? 0);
    if (lines.length !== flags)
      throw new Error(
        `Settings section ${panel.id}: ${lines.length} danger/gold line(s), ${flags} SectionFlag(s) — ` +
          `lines: ${lines.map((el) => JSON.stringify(el.textContent)).join(', ') || 'none'}`,
      );
  }
}
