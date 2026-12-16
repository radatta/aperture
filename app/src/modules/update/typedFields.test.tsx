import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createStubClient } from '../../data/stubClient';
import { renderApp } from '../../test/utils';
import { hasUnsaved, trackTyping, unsavedSpot } from './typedFields';

function Form({ saved = '' }: { saved?: string }) {
  const [line, setLine] = useState(saved);
  const [note, setNote] = useState('');
  const [find, setFind] = useState('');
  const submit = () => {
    setLine('');
    setNote('');
  };
  return (
    <>
      <input aria-label="line" value={line} onChange={(e) => setLine(e.target.value)} />
      <textarea aria-label="note" value={note} onChange={(e) => setNote(e.target.value)} />
      <input
        type="search"
        aria-label="find"
        value={find}
        onChange={(e) => setFind(e.target.value)}
      />
      <input type="checkbox" aria-label="tick" />
      <button onClick={submit}>Submit</button>
    </>
  );
}

describe('typed fields', () => {
  let stop = () => {};
  beforeEach(() => {
    stop = trackTyping();
  });
  afterEach(() => stop());

  it.each(['line', 'note'])(
    'a controlled %s is unsaved once typed in, until it is submitted',
    async (name) => {
      const user = userEvent.setup();
      render(<Form />);
      expect(hasUnsaved()).toBe(false);
      await user.type(screen.getByLabelText(name), 'milk');
      expect(hasUnsaved()).toBe(true);
      expect(unsavedSpot()).toBe(screen.getByLabelText(name));
      await user.click(screen.getByRole('button', { name: 'Submit' }));
      expect(hasUnsaved()).toBe(false);
    },
  );

  it('text put back after a submit that failed is unsaved again', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<input aria-label="line" defaultValue="" />);
    const line = screen.getByLabelText<HTMLInputElement>('line');
    await user.type(line, 'milk');
    line.value = '';
    expect(hasUnsaved()).toBe(false);
    line.value = 'milk';
    rerender(<input aria-label="line" defaultValue="" />);
    expect(hasUnsaved()).toBe(true);
  });

  it('a field opened with text counts only once that text changes, and not when it is typed back', async () => {
    const user = userEvent.setup();
    render(<Form saved="milk" />);
    const line = screen.getByLabelText('line');
    await user.click(line);
    expect(hasUnsaved()).toBe(false);
    await user.type(line, 's');
    expect(hasUnsaved()).toBe(true);
    await user.type(line, '{Backspace}');
    expect(hasUnsaved()).toBe(false);
  });

  it('a search box and a checkbox are not text to lose', async () => {
    const user = userEvent.setup();
    render(<Form />);
    await user.type(screen.getByLabelText('find'), 'milk');
    await user.click(screen.getByLabelText('tick'));
    expect(hasUnsaved()).toBe(false);
  });

  it('a field that went away takes its text with it', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Form />);
    await user.type(screen.getByLabelText('line'), 'milk');
    unmount();
    expect(hasUnsaved()).toBe(false);
  });

  it('a field already focused when the listening starts still counts', async () => {
    stop();
    const user = userEvent.setup();
    render(<Form />);
    await user.click(screen.getByLabelText('line'));
    stop = trackTyping();
    await user.keyboard('milk');
    expect(hasUnsaved()).toBe(true);
  });
});

// Words no field holds, through the real app (its bar does the listening).
describe('a sitting’s review', () => {
  const open = async (
    api = createStubClient({ seed: true, storageKey: `up-${Math.random()}` }),
  ) => {
    const id = (await api.listSittings()).find((s) => s.problemSlug === 'two-sum')!.id;
    renderApp({ api, path: `/recruiting/sittings/${id}` });
    return screen.findByLabelText('Tags');
  };
  const save = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: 'Save review' }));
    await screen.findByText('Saved.');
    await waitFor(() => expect(hasUnsaved()).toBe(false));
  };

  it('a tag that became a chip is unsaved until Save', async () => {
    const user = userEvent.setup();
    const tags = await open();
    expect(hasUnsaved()).toBe(false);
    await user.type(tags, 'hash map{Enter}');
    expect((tags as HTMLInputElement).value).toBe('');
    expect(hasUnsaved()).toBe(true);
    expect(unsavedSpot()).toBe(tags);
    await save(user);
  });

  it('a ticked draft line is unsaved until Save', async () => {
    const user = userEvent.setup();
    const api = createStubClient({ seed: true, storageKey: `up-${Math.random()}` });
    await open(api);
    await user.click(screen.getByRole('button', { name: 'Draft with Claude' }));
    const draft = await screen.findByRole('group', { name: 'Claude’s draft' });
    expect(hasUnsaved()).toBe(false);
    await user.click(within(draft).getByLabelText('Keep draft line 1'));
    expect(hasUnsaved()).toBe(true);
    await save(user);
  });
});
