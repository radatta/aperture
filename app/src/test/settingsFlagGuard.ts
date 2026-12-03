// Every danger or gold line inside a Settings section has a SectionFlag beside it, so it shows in the header
// when the section is closed — and no flag outlives its line (docs/product/CONVENTIONS.md → Settings sections).
// Counts the outermost toned element per line (a flag sits beside each); a menu's danger item is an action, not
// an alert. setup.ts runs it after every test, before the unmount; no imports, so loading it there pulls no app
// module in ahead of a test file's vi.mock. Known limit: it compares counts, so a stray flag and an unflagged
// line in the same section cancel out — the flag sits under its line's own condition to keep that from happening.
export function settingsFlagProblems(root: ParentNode = document): string | null {
  const problems: string[] = [];
  for (const button of root.querySelectorAll<HTMLButtonElement>('h2 > button[aria-controls]')) {
    const panel = document.getElementById(button.getAttribute('aria-controls') ?? '');
    if (!panel?.id.startsWith('settings-panel-')) continue;
    const toned = '.text-danger, .text-gold';
    const lines = [...panel.querySelectorAll(toned)].filter(
      (el) => !el.closest('[role="menu"]') && !el.parentElement?.closest(toned),
    );
    const flags = Number(button.dataset.flags ?? 0);
    if (lines.length !== flags)
      problems.push(
        `Settings section ${panel.id}: ${lines.length} danger/gold line(s), ${flags} SectionFlag(s) — ` +
          `lines: ${lines.map((el) => JSON.stringify(el.textContent)).join(', ') || 'none'}`,
      );
  }
  return problems.length ? problems.join('\n') : null;
}
