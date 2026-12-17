import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FocusHomeContext } from '../../lib/focusHome';
import { LoadError } from '.';

describe('LoadError', () => {
  it('says what failed as an alert, with a Retry that calls back', () => {
    const onRetry = vi.fn();
    render(<LoadError onRetry={onRetry}>Couldn’t load categories.</LoadError>);
    expect(screen.getByRole('alert').textContent).toContain('Couldn’t load categories.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('omits Retry when there is nothing to retry', () => {
    render(<LoadError>Couldn’t load categories.</LoadError>);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('as it goes, hands its focus to the area it’s in; with no area, or no focus, does nothing', () => {
    const home = vi.fn();
    const line = <LoadError onRetry={() => {}}>Couldn’t load categories.</LoadError>;
    const show = (focus: boolean, area: typeof home | null) => {
      const { unmount } = render(
        <FocusHomeContext.Provider value={area}>{line}</FocusHomeContext.Provider>,
      );
      const alert = screen.getByRole('alert');
      if (focus) screen.getByRole('button', { name: 'Retry' }).focus();
      unmount();
      return alert;
    };
    show(false, home);
    show(true, null);
    expect(home).not.toHaveBeenCalled();
    const alert = show(true, home);
    expect(home.mock.calls).toEqual([[alert]]);
  });
});
