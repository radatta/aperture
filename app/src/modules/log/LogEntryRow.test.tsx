import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LogEntry } from '@aperture/shared';
import { LogEntryRow } from './LogEntryRow';

const entry = (over: Partial<LogEntry> = {}): LogEntry => ({
  id: 'e1',
  userId: 'u',
  createdAt: Date.parse('2026-08-04T17:00:00Z'),
  updatedAt: 0,
  deletedAt: null,
  day: '2026-08-04',
  text: 'disk pw',
  ...over,
});

function row(e: LogEntry) {
  const onTogglePrivate = vi.fn();
  render(
    <ul>
      <LogEntryRow entry={e} onSave={vi.fn()} onTogglePrivate={onTogglePrivate} />
    </ul>,
  );
  return onTogglePrivate;
}

afterEach(cleanup);

describe('LogEntryRow lock', () => {
  it('reads pressed on a private entry, keeps the text visible, and toggles on tap', async () => {
    const toggle = row(entry({ private: true }));
    const lock = screen.getByRole('button', { name: 'Private entry' });
    expect(lock.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('disk pw')).toBeTruthy();
    await userEvent.click(lock);
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it('is unpressed on an entry stored before the flag existed', () => {
    row(entry());
    expect(screen.getByRole('button', { name: 'Private entry' }).getAttribute('aria-pressed')).toBe(
      'false',
    );
  });

  it('stays reachable while the text is being edited', async () => {
    const toggle = row(entry({ private: false }));
    await userEvent.click(screen.getByTitle('Edit this entry'));
    expect(screen.getByRole('textbox', { name: 'Edit entry' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Private entry' }));
    expect(toggle).toHaveBeenCalledTimes(1);
  });
});

// The stored text can change under a mounted row: another device's edit, read back with the day.
describe('LogEntryRow edit over a changed entry', () => {
  const setup = (over: Partial<LogEntry> = {}) => {
    const onSave = vi.fn();
    const ui = (o: Partial<LogEntry>) => (
      <ul>
        <LogEntryRow entry={entry(o)} onSave={onSave} onTogglePrivate={vi.fn()} />
      </ul>
    );
    const { rerender } = render(ui(over));
    return { onSave, stored: (text: string) => rerender(ui({ ...over, text })) };
  };
  const tapRow = () => userEvent.click(screen.getByTitle('Edit this entry'));
  const editor = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Edit entry' });
  const tapAway = () => userEvent.click(document.body);

  it('opens on the stored text, not the text from when the row first showed', async () => {
    const { onSave, stored } = setup({ text: 'milk' });
    stored('oat milk');
    await tapRow();
    expect(editor().value).toBe('oat milk');
    await tapAway();
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText('oat milk')).toBeTruthy();
  });

  it('writes nothing when the text changes under an open editor nobody typed in', async () => {
    const { onSave, stored } = setup({ text: 'milk' });
    await tapRow();
    stored('oat milk');
    await tapAway();
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText('oat milk')).toBeTruthy();
  });

  it('an edit made over an edit stays marked until it is the stored text', async () => {
    const { onSave, stored } = setup({ text: 'a' });
    const edit = async (text: string) => {
      await tapRow();
      await userEvent.clear(editor());
      await userEvent.type(editor(), `${text}{Enter}`);
    };
    await edit('b');
    await edit('c');
    stored('b'); // the first one landed and was read back
    expect(screen.getByText('c')).toBeTruthy();
    expect(screen.getByText('Not saved yet')).toBeTruthy();
    stored('c');
    expect(screen.queryByText('Not saved yet')).toBeNull();
    expect(onSave.mock.calls).toEqual([['b'], ['c']]);
  });

  it('typing the old text back over an edit still saving sends it', async () => {
    const { onSave } = setup({ text: 'a' });
    await tapRow();
    await userEvent.type(editor(), 'b{Enter}');
    await tapRow();
    await userEvent.type(editor(), '{Backspace}{Enter}');
    expect(onSave.mock.calls).toEqual([['ab'], ['a']]);
    expect(screen.queryByText('Not saved yet')).toBeNull();
  });

  it('an edit not stored yet, opened again: leaving writes nothing, Enter sends it again', async () => {
    const { onSave } = setup({ text: 'a' });
    await tapRow();
    await userEvent.type(editor(), 'b{Enter}');
    await tapRow();
    await tapAway();
    expect(onSave.mock.calls).toEqual([['ab']]);
    expect(screen.getByText('Not saved yet')).toBeTruthy();
    await tapRow();
    await userEvent.keyboard('{Enter}');
    expect(onSave.mock.calls).toEqual([['ab'], ['ab']]);
  });

  it('Escape drops what was typed, not an edit already sent', async () => {
    const { onSave } = setup({ text: 'a' });
    await tapRow();
    await userEvent.type(editor(), 'b{Enter}');
    await tapRow();
    await userEvent.type(editor(), 'c{Escape}');
    expect(screen.getByText('ab')).toBeTruthy();
    expect(screen.getByText('Not saved yet')).toBeTruthy();
    expect(onSave.mock.calls).toEqual([['ab']]);
  });

  it.each(['{Enter}', '{Escape}'])('%s hands the focus to the row', async (key) => {
    setup({ text: 'a' });
    await tapRow();
    await userEvent.type(editor(), `b${key}`);
    expect(document.activeElement).toBe(screen.getByTitle('Edit this entry'));
  });

  it('a tap away leaves the focus where it went', async () => {
    setup({ text: 'a' });
    await tapRow();
    await userEvent.type(editor(), 'b');
    await userEvent.click(screen.getByRole('button', { name: 'Private entry' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Private entry' }));
  });

  it('Enter held down sends an edit once', async () => {
    const { onSave } = setup({ text: 'a' });
    await tapRow();
    await userEvent.type(editor(), 'b{Enter}');
    await tapRow(); // what the held key does next: it presses the row the focus went to
    fireEvent.keyDown(editor(), { key: 'Enter', repeat: true });
    expect(onSave.mock.calls).toEqual([['ab']]);
  });

  it('a capture the server has not stored yet can’t be edited', () => {
    setup({ id: 'tmp-1' });
    expect(screen.getByTitle<HTMLButtonElement>('Edit this entry').disabled).toBe(true);
  });
});
