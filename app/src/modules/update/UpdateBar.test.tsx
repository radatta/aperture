import type { ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render as rtlRender, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../test/deferred';
import { SaveError } from '../../components/SaveError';
import { countCalls, QUIET_CAP_MS, QUIET_MS } from '../../data/calls';
import { useFieldSave } from '../../lib/useFieldSave';
import { PomodoroContext, type PomodoroContextValue } from '../pomodoro/pomodoro-context';
import { page } from './reload';
import { ARM_MS, UpdateBarView } from './UpdateBar';

// What the check last found; a rerender picks it up.
let found: { shell: string | null; ready: boolean; hours: number };
const UpdateBar = ({ paused }: { paused: boolean }) => <UpdateBarView paused={paused} {...found} />;

let timers: { paused: boolean }[] = [];
const render = (ui: ReactElement) => {
  const qc = new QueryClient();
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={qc}>
        <PomodoroContext value={{ timers } as unknown as PomodoroContextValue}>
          {children}
        </PomodoroContext>
      </QueryClientProvider>
    ),
  });
};

const bar = () => screen.queryByText('A new version is ready.');
const update = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Update now' });
const later = () => screen.getByRole('button', { name: 'Later' });
const setShell = (shell: string | null, ready = true, hours = 0) =>
  void (found = { shell, ready, hours });
const hideAndReturn = () => {
  const v = vi.spyOn(document, 'visibilityState', 'get');
  for (const state of ['hidden', 'visible'] as const) {
    v.mockReturnValue(state);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
  }
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(page, 'reload').mockImplementation(() => {});
  timers = [];
  setShell('new');
});

describe('UpdateBar', () => {
  it('shows nothing while the builds match, but its status region is already there', () => {
    setShell('same', false);
    const { container, rerender } = render(<UpdateBar paused={false} />);
    const status = screen.getByRole('status');
    expect(bar()).toBeNull();
    expect(container.firstElementChild?.className).toContain('sr-only'); // out of flow: no gap in the dock
    setShell('new');
    rerender(<UpdateBar paused={false} />);
    expect(screen.getByRole('status')).toBe(status);
    expect(status.textContent).toBe('A new version is ready.');
  });

  it('takes no focus when it appears, and holds the update button until a stray tap has passed', () => {
    render(
      <>
        <input aria-label="note" autoFocus />
        <UpdateBar paused={false} />
      </>,
    );
    expect(document.activeElement).toBe(screen.getByLabelText('note'));
    expect(update().disabled).toBe(true);
    act(() => void vi.advanceTimersByTime(ARM_MS));
    expect(update().disabled).toBe(false);
  });

  it('goes on Later with focus kept, and stays gone for this build', () => {
    const { container, rerender } = render(<UpdateBar paused={false} />);
    later().focus();
    fireEvent.click(later());
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(container.firstElementChild);
    rerender(<UpdateBar paused={false} />);
    expect(bar()).toBeNull();
  });

  it('comes back after Later for another build', () => {
    const { rerender } = render(<UpdateBar paused={false} />);
    fireEvent.click(later());
    setShell('newer');
    rerender(<UpdateBar paused={false} />);
    expect(bar()).not.toBeNull();
  });

  it('comes back after Later at the next hourly check', () => {
    const { rerender } = render(<UpdateBar paused={false} />);
    fireEvent.click(later());
    setShell('new', true, 1);
    rerender(<UpdateBar paused={false} />);
    expect(bar()).not.toBeNull();
  });

  it('comes back after Later once the app was left', () => {
    render(<UpdateBar paused={false} />);
    fireEvent.click(later());
    hideAndReturn();
    expect(bar()).not.toBeNull();
  });

  it('shows and says nothing while paused', () => {
    const { rerender } = render(<UpdateBar paused />);
    expect(screen.getByRole('status').textContent).toBe('');
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<UpdateBar paused={false} />);
    expect(bar()).not.toBeNull();
  });

  it('goes away by itself when the builds match again, leaving focus elsewhere alone', () => {
    const tree = () => (
      <>
        <input aria-label="note" autoFocus />
        <UpdateBar paused={false} />
      </>
    );
    const { rerender } = render(tree());
    setShell('same', false);
    rerender(tree());
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText('note'));
  });
});

// What a tap does. A save is any call through the counted client (data/calls.ts).
describe('the tap', () => {
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const says = () => screen.getByRole('status').textContent ?? '';
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const type = (value: string) => {
    const field = screen.getByLabelText('note');
    act(() => field.focus());
    fireEvent.input(field, { target: { value } });
    return field;
  };
  const tree = (paused = false) => (
    <>
      <textarea aria-label="note" />
      <UpdateBar paused={paused} />
    </>
  );
  const open = async () => {
    const r = render(tree());
    await wait(ARM_MS);
    return r;
  };
  // A save the test settles by hand.
  const save = () => {
    const { promise, resolve, reject } = deferred();
    const client = countCalls({ save: () => promise });
    client.save().catch(() => {});
    return { resolve, reject };
  };

  it('never reloads without one: three hours ready, typed in, left and come back to', async () => {
    await open();
    type('milk');
    for (let h = 1; h <= 3; h++) {
      await wait(3_600_000);
      hideAndReturn();
    }
    expect(bar()).not.toBeNull();
    expect(page.reload).not.toHaveBeenCalled();
  });

  it('reloads at once when nothing would be lost, a second tap adding nothing', async () => {
    await open();
    press('Update now');
    fireEvent.click(screen.getByRole('button', { name: /Updat/ }));
    await wait(QUIET_MS);
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('asks over unsaved text; Show me goes to it, and the next tap asks again', async () => {
    await open();
    const field = type('milk');
    press('Update now');
    await wait(QUIET_MS);
    expect(says()).toBe('What you entered here may not be saved. Updating reloads the app.');
    act(() => field.blur());
    press('Show me');
    expect(document.activeElement).toBe(field);
    expect(page.reload).not.toHaveBeenCalled();
    await wait(ARM_MS);
    press('Update now');
    await wait(QUIET_MS);
    expect(says()).toContain('may not be saved');
    expect(page.reload).not.toHaveBeenCalled();
  });

  it('Update anyway reloads, but not from the same double tap', async () => {
    await open();
    type('milk');
    press('Update now');
    await wait(QUIET_MS);
    press('Update anyway');
    await wait(QUIET_MS);
    expect(page.reload).not.toHaveBeenCalled();
    await wait(ARM_MS);
    press('Update anyway');
    await wait(QUIET_MS);
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('Later drops the question as well', async () => {
    await open();
    type('milk');
    press('Update now');
    await wait(QUIET_MS);
    press('Later');
    expect(says()).toBe('');
    hideAndReturn();
    expect(says()).toBe('A new version is ready.');
  });

  it('waits for a save under way, then reloads once', async () => {
    const s = save();
    await open();
    press('Update now');
    await wait(1000);
    expect(page.reload).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Updating…' })).toBeTruthy();
    s.resolve();
    await wait(QUIET_MS + 100);
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('asks when the save fails', async () => {
    const s = save();
    await open();
    press('Update now');
    await wait(1000);
    expect(says()).toContain('Updating…'); // read out while it waits
    s.reject(new Error('down'));
    await wait(QUIET_MS + 100);
    expect(says()).toBe('Something didn’t go through. Updating reloads the app.');
    expect(page.reload).not.toHaveBeenCalled();
  });

  it('asks when a save is still going at the cap, and goes on once told', async () => {
    save();
    await open();
    press('Update now');
    await wait(QUIET_CAP_MS);
    expect(says()).toContain('still saving or loading');
    expect(page.reload).not.toHaveBeenCalled();
    await wait(ARM_MS);
    press('Update anyway');
    await wait(QUIET_CAP_MS);
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('Update anyway asks again over what came after the question, and that button arms afresh', async () => {
    timers = [{ paused: true }];
    await open();
    press('Update now');
    await wait(QUIET_MS);
    await wait(ARM_MS);
    expect(says()).toBe('Your paused timer won’t stay paused. Updating reloads the app.');
    type('milk');
    press('Update anyway');
    await wait(QUIET_MS);
    expect(says()).toContain('What you entered here may not be saved.');
    expect(page.reload).not.toHaveBeenCalled();
    press('Update anyway'); // the same double tap
    await wait(QUIET_MS);
    expect(page.reload).not.toHaveBeenCalled();
    await wait(ARM_MS);
    press('Update anyway');
    await wait(QUIET_MS);
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('Show me goes to where the text is now, not where it was when the question came up', async () => {
    await open();
    const field = type('milk') as HTMLTextAreaElement;
    press('Update now');
    await wait(QUIET_MS);
    field.value = ''; // its form cleared it, and nothing rendered the bar again
    const other = document.body.appendChild(document.createElement('textarea'));
    act(() => other.focus());
    fireEvent.input(other, { target: { value: 'eggs' } });
    act(() => other.blur());
    press('Show me');
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it('Show me does nothing while an agreed reload is waiting', async () => {
    await open();
    const field = type('milk');
    press('Update now');
    await wait(QUIET_MS);
    await wait(ARM_MS);
    press('Update anyway');
    act(() => field.blur());
    press('Show me');
    expect(document.activeElement).not.toBe(field);
    await wait(QUIET_MS);
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('Update anyway waits for a save started since, and asks if it fails', async () => {
    await open();
    type('milk');
    press('Update now');
    await wait(QUIET_MS);
    await wait(ARM_MS);
    const s = save();
    press('Update anyway');
    await wait(1000);
    expect(page.reload).not.toHaveBeenCalled();
    s.reject(new Error('down'));
    await wait(QUIET_MS + 100);
    expect(says()).toContain('Something didn’t go through.');
    expect(page.reload).not.toHaveBeenCalled();
  });

  it('a paused timer is named; a running one isn’t', async () => {
    timers = [{ paused: false }, { paused: true }];
    await open();
    press('Update now');
    await wait(QUIET_MS);
    expect(says()).toBe('Your paused timer won’t stay paused. Updating reloads the app.');
    expect(screen.queryByRole('button', { name: 'Show me' })).toBeNull();
    expect(page.reload).not.toHaveBeenCalled();
  });

  it('a running timer alone doesn’t ask', async () => {
    timers = [{ paused: false }];
    await open();
    press('Update now');
    await wait(QUIET_MS);
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('does nothing once the bar is gone: the Flux stage was opened during the wait', async () => {
    const s = save();
    const { rerender } = await open();
    press('Update now');
    rerender(tree(true));
    s.resolve();
    await wait(1000);
    expect(page.reload).not.toHaveBeenCalled();
  });

  it.each(['lands', 'fails'])(
    'Later during the wait drops the tap, also if the app is left and come back to before the save %s',
    async (how) => {
      const s = save();
      await open();
      press('Update now');
      await wait(1000);
      press('Later');
      hideAndReturn();
      if (how === 'lands') s.resolve();
      else s.reject(new Error('down'));
      await wait(QUIET_MS + 100);
      expect(page.reload).not.toHaveBeenCalled();
      expect(says()).toBe('A new version is ready.');
      await wait(ARM_MS);
      press('Update now'); // and the next tap works
      await wait(QUIET_MS);
      expect(page.reload).toHaveBeenCalledTimes(1);
    },
  );

  // A field whose save fails (lib/useFieldSave), on a page that closes and opens again.
  describe('over a save that failed', () => {
    function Hours() {
      const f = useFieldSave<string>({
        id: 'test',
        stored: '5',
        parse: (text) => ({ value: text, text }),
        save: () => Promise.reject(new Error('503')),
        reread: () => Promise.resolve('5'),
      });
      return (
        <>
          <button onClick={() => f.put('6')}>6h</button>
          {f.error && <SaveError error={f.error} onRetry={f.canRetry ? f.saveNow : undefined} />}
        </>
      );
    }
    const pages = (onHours: boolean) => (
      <>
        {onHours && <Hours />}
        <UpdateBar paused={false} />
      </>
    );
    const failed = async () => {
      const r = render(pages(true));
      await wait(ARM_MS);
      press('6h');
      await wait(0);
      screen.getByRole('button', { name: 'Try again' });
      return r;
    };

    it('asks over a save kept for a closed page, with no Show me; Update anyway reloads', async () => {
      const { rerender } = await failed();
      rerender(pages(false));
      press('Update now');
      await wait(QUIET_MS);
      expect(says()).toContain('on another page');
      expect(screen.queryByRole('button', { name: 'Show me' })).toBeNull();
      expect(page.reload).not.toHaveBeenCalled();
      await wait(ARM_MS);
      press('Update anyway');
      await wait(QUIET_MS);
      expect(page.reload).toHaveBeenCalledTimes(1);
    });

    it('asks over a kept save put back in its field; Show me goes to its Try again', async () => {
      const { rerender } = await failed();
      rerender(pages(false));
      rerender(pages(true));
      press('Update now');
      await wait(QUIET_MS);
      expect(says()).not.toContain('on another page');
      press('Show me');
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Try again' }));
      expect(page.reload).not.toHaveBeenCalled();
    });
  });
});
