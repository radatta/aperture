import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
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
});
