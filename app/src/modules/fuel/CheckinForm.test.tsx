import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { bodyOf } from '@aperture/shared';
import type { BodyCheckin, CheckinPatch } from '@aperture/shared';
import { CheckinForm } from './CheckinForm';

const group = (name: string) => screen.getByRole('radiogroup', { name });
const radio = (groupName: string, label: string) =>
  within(group(groupName)).getByRole('radio', { name: label });
const checkedIn = (groupName: string) =>
  within(group(groupName))
    .getAllByRole('radio')
    .filter((r) => r.getAttribute('aria-checked') === 'true')
    .map((r) => r.textContent);

const row = (over: Partial<BodyCheckin> = {}): BodyCheckin => ({
  day: '2026-08-20',
  sleepHours: null,
  sleepQuality: null,
  energy: null,
  neckPain: null,
  stomach: null,
  mood: null,
  note: '',
  updatedAt: 1,
  ...over,
});

// A deferred answer per patch, so a test decides when (and whether) each write lands.
function deferredPatches() {
  const calls: { patch: CheckinPatch; resolve: () => void; reject: (e: Error) => void }[] = [];
  const onPatch = vi.fn(
    (patch: CheckinPatch) =>
      new Promise<void>((resolve, reject) => {
        calls.push({ patch, resolve, reject });
      }),
  );
  return { calls, onPatch };
}

describe('CheckinForm — taps (T16)', () => {
  it('untouched: nothing chosen and nothing written on mount', () => {
    const onPatch = vi.fn(async () => {});
    render(<CheckinForm checkin={null} onPatch={onPatch} />);
    for (const name of [
      'Sleep (hours, last night)',
      'Sleep quality (1–5)',
      'Energy (1–5)',
      'Neck pain (0–10)',
      'Stomach',
    ])
      expect(checkedIn(name)).toEqual([]);
    expect(onPatch).not.toHaveBeenCalled();
  });

  it('five taps are five patches, sent one at a time in tap order', async () => {
    const { calls, onPatch } = deferredPatches();
    const user = userEvent.setup();
    render(<CheckinForm checkin={null} onPatch={onPatch} />);
    await user.click(radio('Sleep (hours, last night)', '7.5'));
    await user.click(radio('Sleep quality (1–5)', '4'));
    await user.click(radio('Energy (1–5)', '3'));
    await user.click(radio('Neck pain (0–10)', '2'));
    await user.click(radio('Stomach', 'OK'));
    // The draft shows every tap at once, though only the first patch is in flight.
    expect(checkedIn('Energy (1–5)')).toEqual(['3']);
    expect(checkedIn('Stomach')).toEqual(['OK']);
    expect(onPatch).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) {
      await waitFor(() => expect(onPatch).toHaveBeenCalledTimes(i + 1));
      calls[i]!.resolve();
    }
    expect(calls.map((c) => c.patch)).toEqual([
      { sleepHours: 7.5 },
      { sleepQuality: 4 },
      { energy: 3 },
      { neckPain: 2 },
      { stomach: 'ok' },
    ]);
  });

  it('a second tap on the chosen value clears it', async () => {
    const onPatch = vi.fn(async () => {});
    const user = userEvent.setup();
    render(<CheckinForm checkin={row({ energy: 3 })} onPatch={onPatch} />);
    expect(checkedIn('Energy (1–5)')).toEqual(['3']);
    await user.click(radio('Energy (1–5)', '3'));
    await waitFor(() => expect(onPatch).toHaveBeenCalledWith({ energy: null }));
    expect(checkedIn('Energy (1–5)')).toEqual([]);
  });

  it('a failed write keeps the tap, marks it unsaved and offers Retry', async () => {
    const { calls, onPatch } = deferredPatches();
    const user = userEvent.setup();
    render(<CheckinForm checkin={null} onPatch={onPatch} />);
    await user.click(radio('Neck pain (0–10)', '4'));
    await waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.reject(new Error('offline'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Couldn’t save the check-in');
    expect(within(group('Neck pain (0–10)')).getByText('Not saved')).toBeTruthy();
    expect(checkedIn('Neck pain (0–10)')).toEqual(['4']);
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.patch).toEqual({ neckPain: 4 });
    calls[1]!.resolve();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('a later tap on the failed field supersedes the failure', async () => {
    const { calls, onPatch } = deferredPatches();
    const user = userEvent.setup();
    render(<CheckinForm checkin={null} onPatch={onPatch} />);
    await user.click(radio('Energy (1–5)', '2'));
    await user.click(radio('Energy (1–5)', '4'));
    await waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.reject(new Error('offline'));
    await waitFor(() => expect(calls).toHaveLength(2));
    calls[1]!.resolve();
    await waitFor(() => expect(onPatch).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(checkedIn('Energy (1–5)')).toEqual(['4']);
  });

  it('disabled while the day cannot be read: no tap writes', async () => {
    const onPatch = vi.fn(async () => {});
    const user = userEvent.setup();
    render(<CheckinForm checkin={null} onPatch={onPatch} disabled />);
    expect((radio('Energy (1–5)', '3') as HTMLButtonElement).disabled).toBe(true);
    await user.click(radio('Energy (1–5)', '3'));
    expect(onPatch).not.toHaveBeenCalled();
  });

  it('Other sleep opens a half-hour stepper; opening it writes nothing', async () => {
    const onPatch = vi.fn(async () => {});
    const user = userEvent.setup();
    render(<CheckinForm checkin={null} onPatch={onPatch} />);
    await user.click(radio('Sleep (hours, last night)', 'Other'));
    expect(onPatch).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Half an hour less' }));
    await waitFor(() => expect(onPatch).toHaveBeenLastCalledWith({ sleepHours: 6.5 }));
    await user.click(screen.getByRole('button', { name: 'Half an hour less' }));
    await waitFor(() => expect(onPatch).toHaveBeenLastCalledWith({ sleepHours: 6 }));
    // The stepper stays open across a chip's value; a chip tap closes it.
    expect(checkedIn('Sleep (hours, last night)')).toEqual(['Other']);
    expect(screen.getByRole('group', { name: 'Other sleep' }).textContent).toContain('6 h');
    await user.click(radio('Sleep (hours, last night)', '8'));
    await waitFor(() => expect(onPatch).toHaveBeenLastCalledWith({ sleepHours: 8 }));
    expect(checkedIn('Sleep (hours, last night)')).toEqual(['8']);
    expect(screen.queryByRole('group', { name: 'Other sleep' })).toBeNull();
  });

  it('complete at mount: one summary line with Edit; mood and the note sit behind More', async () => {
    const onPatch = vi.fn(async () => {});
    const user = userEvent.setup();
    const full = row({ sleepHours: 7, sleepQuality: 3, energy: 4, neckPain: 1, stomach: 'off' });
    render(<CheckinForm checkin={full} onPatch={onPatch} />);
    // "_" stands for a space that can't break: the line wraps only after a dot.
    expect(screen.getByText(/^Check-in · Slept 7 h/).textContent).toBe(
      'Check-in_· Slept_7_h_· quality_3_· energy_4_· neck_1_· stomach_off'.replaceAll(
        '_',
        '\u00a0',
      ),
    );
    expect(screen.queryByRole('radiogroup')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(checkedIn('Energy (1–5)')).toEqual(['4']);
    // Edit unmounted itself: focus is on the opened form, not the page.
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Check-in' }));
    expect(screen.queryByRole('radiogroup', { name: 'Mood (1–5)' })).toBeNull();
    const more = screen.getByRole('button', { name: 'More' });
    await user.click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    await user.type(screen.getByLabelText('Note'), '  slow day ');
    await user.click(screen.getByRole('button', { name: 'Save note' }));
    await waitFor(() => expect(onPatch).toHaveBeenCalledWith({ note: 'slow day' }));
  });
});

describe('CheckinForm — a radio group per scale (T17)', () => {
  it('roles, one tab stop, arrows move and check, Space checks and never clears', async () => {
    const onPatch = vi.fn(async () => {});
    const user = userEvent.setup();
    render(<CheckinForm checkin={row({ energy: 2 })} onPatch={onPatch} />);
    const energy = within(group('Energy (1–5)')).getAllByRole('radio');
    expect(energy.map((r) => r.getAttribute('tabindex'))).toEqual(['-1', '0', '-1', '-1', '-1']);
    energy[1]!.focus();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(energy[2]);
    await waitFor(() => expect(onPatch).toHaveBeenLastCalledWith({ energy: 3 }));
    expect(energy[2]!.getAttribute('aria-checked')).toBe('true');
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    await waitFor(() => expect(onPatch).toHaveBeenLastCalledWith({ energy: 1 }));
    const calls = onPatch.mock.calls.length;
    await user.keyboard(' ');
    expect(onPatch.mock.calls.length).toBe(calls); // Space on the checked option keeps it
    expect(energy[0]!.getAttribute('aria-checked')).toBe('true');
    // Space on an unchecked option checks it.
    const neck = within(group('Neck pain (0–10)')).getAllByRole('radio');
    neck[0]!.focus();
    await user.keyboard(' ');
    await waitFor(() => expect(onPatch).toHaveBeenLastCalledWith({ neckPain: 0 }));
  });
});

describe('CheckinForm — assistive clicks and a late row', () => {
  it('a click with no pointer detail picks a value; a tap after a Space press is not swallowed', async () => {
    const onPatch = vi.fn(async () => {});
    const user = userEvent.setup();
    render(<CheckinForm checkin={null} onPatch={onPatch} />);
    fireEvent.click(radio('Energy (1–5)', '2')); // detail 0, no keydown: how assistive tech clicks
    await waitFor(() => expect(onPatch).toHaveBeenLastCalledWith({ energy: 2 }));
    radio('Neck pain (0–10)', '3').focus();
    await user.keyboard(' ');
    await waitFor(() => expect(onPatch).toHaveBeenLastCalledWith({ neckPain: 3 }));
    await new Promise((r) => setTimeout(r, 0));
    await user.click(radio('Neck pain (0–10)', '3')); // a tap on the checked option clears it
    await waitFor(() => expect(onPatch).toHaveBeenLastCalledWith({ neckPain: null }));
  });

  it('mounted disabled before the day loads: the row arriving fills the note and collapses a complete check-in', async () => {
    const onPatch = vi.fn(async () => {});
    const user = userEvent.setup();
    const { rerender } = render(<CheckinForm checkin={null} onPatch={onPatch} disabled />);
    rerender(<CheckinForm checkin={row({ energy: 3, note: 'stored note' })} onPatch={onPatch} />);
    await user.click(screen.getByRole('button', { name: 'More' }));
    expect((screen.getByLabelText('Note') as HTMLTextAreaElement).value).toBe('stored note');
    expect((screen.getByRole('button', { name: 'Save note' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    const full = row({ sleepHours: 7, sleepQuality: 3, energy: 4, neckPain: 1, stomach: 'ok' });
    const second = render(<CheckinForm checkin={null} onPatch={onPatch} disabled />);
    second.rerender(<CheckinForm checkin={full} onPatch={onPatch} />);
    expect(within(second.container).getByRole('button', { name: 'Edit' })).toBeTruthy();
  });
});

describe('CheckinForm — rows that arrive while the form is open', () => {
  it('a note set elsewhere shows as soon as the row carries it, even after a tap; Save stays off until typing', async () => {
    const onPatch = vi.fn(async () => {});
    const user = userEvent.setup();
    const { rerender } = render(<CheckinForm checkin={null} onPatch={onPatch} />);
    await user.click(radio('Energy (1–5)', '3'));
    await user.click(screen.getByRole('button', { name: 'More' }));
    rerender(<CheckinForm checkin={row({ energy: 3, note: 'set elsewhere' })} onPatch={onPatch} />);
    expect((screen.getByLabelText('Note') as HTMLTextAreaElement).value).toBe('set elsewhere');
    expect((screen.getByRole('button', { name: 'Save note' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('a complete row arriving under a user mid-check-in leaves the form open', async () => {
    const onPatch = vi.fn(async () => {});
    const user = userEvent.setup();
    const { rerender } = render(<CheckinForm checkin={null} onPatch={onPatch} />);
    await user.click(radio('Energy (1–5)', '4'));
    const full = row({ sleepHours: 7, sleepQuality: 3, energy: 4, neckPain: 1, stomach: 'ok' });
    rerender(<CheckinForm checkin={full} onPatch={onPatch} />);
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(checkedIn('Energy (1–5)')).toEqual(['4']);
  });

  it('after a Space press, an assistive click (no pointer events) still toggles', async () => {
    const onPatch = vi.fn(async () => {});
    const user = userEvent.setup();
    render(<CheckinForm checkin={null} onPatch={onPatch} />);
    radio('Energy (1–5)', '2').focus();
    await user.keyboard(' ');
    await waitFor(() => expect(onPatch).toHaveBeenLastCalledWith({ energy: 2 }));
    fireEvent.click(radio('Energy (1–5)', '2'));
    await waitFor(() => expect(onPatch).toHaveBeenLastCalledWith({ energy: null }));
  });
});

describe('CheckinForm — a view without body (T21)', () => {
  it('an old view reads as an empty day: the untouched form', () => {
    const onPatch = vi.fn(async () => {});
    render(<CheckinForm checkin={bodyOf({}).checkin} onPatch={onPatch} />);
    expect(checkedIn('Energy (1–5)')).toEqual([]);
    expect(onPatch).not.toHaveBeenCalled();
  });
});
