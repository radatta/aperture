import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ARM_MS, UpdateBar } from './UpdateBar';
import { useUpdateReady } from './updateCheck';

vi.mock('./updateCheck', () => ({ useUpdateReady: vi.fn() }));

const bar = () => screen.queryByText('A new version is ready.');
const update = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Update now' });
const later = () => screen.getByRole('button', { name: 'Later' });
const setShell = (shell: string | null, ready = true, hours = 0) =>
  vi.mocked(useUpdateReady).mockReturnValue({ shell, ready, hours });
const hideAndReturn = () => {
  const v = vi.spyOn(document, 'visibilityState', 'get');
  for (const state of ['hidden', 'visible'] as const) {
    v.mockReturnValue(state);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
  }
};

beforeEach(() => {
  vi.useFakeTimers();
  setShell('new');
});

describe('UpdateBar', () => {
  it('shows nothing while the builds match, but its status region is already there', () => {
    setShell('same', false);
    const { rerender } = render(<UpdateBar paused={false} />);
    const status = screen.getByRole('status');
    expect(bar()).toBeNull();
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
