import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useRowAction } from './useRowAction';

describe('useRowAction', () => {
  it('a failure is caught; only an explained one keeps its message', async () => {
    const { result } = renderHook(() => useRowAction({ current: null }));
    const refuse = () => Promise.reject(new Error('Part 2 isn’t finished'));
    await act(() => result.current.run('a', refuse));
    expect(result.current).toMatchObject({ failed: true, message: null });
    await act(() => result.current.run('a', refuse, true));
    expect(result.current).toMatchObject({ failed: true, message: 'Part 2 isn’t finished' });
    await act(() => result.current.run('a', () => Promise.resolve()));
    expect(result.current).toMatchObject({ failed: false, message: null });
  });

  it('each failed row is kept until it is tried again', async () => {
    const { result } = renderHook(() => useRowAction({ current: null }));
    const fails = () => Promise.reject(new Error('503'));
    await act(() => Promise.all([result.current.run('a', fails), result.current.run('b', fails)]));
    expect([...result.current.failedIds]).toEqual(['a', 'b']);
    await act(() => result.current.run('b', () => Promise.resolve()));
    expect([...result.current.failedIds]).toEqual(['a']);
  });

  it('a failure, and the next one, brings the line that says it into view; the button’s focus doesn’t scroll back', async () => {
    const { result } = renderHook(() => useRowAction({ current: null }));
    const line = document.createElement('div');
    line.scrollIntoView = vi.fn();
    result.current.lineRef.current = line;
    const button = document.body.appendChild(document.createElement('button'));
    const focus = vi.spyOn(button, 'focus');
    // As a browser does when the row's button is disabled while it runs.
    const fails = () => (button.blur(), Promise.reject(new Error('503')));
    try {
      for (const times of [1, 2]) {
        button.focus();
        focus.mockClear();
        await act(() => result.current.run('a', fails));
        expect(line.scrollIntoView).toHaveBeenCalledTimes(times);
        await waitFor(() => expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]));
      }
      await act(() => result.current.run('a', () => Promise.resolve()));
      expect(line.scrollIntoView).toHaveBeenCalledTimes(2);
    } finally {
      button.remove();
    }
  });
});
