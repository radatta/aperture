import { useState } from 'react';
import type { LogEntry } from '@aperture/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createStubClient } from '../../data/stubClient';
import { renderApp } from '../../test/utils';
import { TokenReveal } from '../../pages/Settings/PlacesSection';
import { CheckinForm } from '../fuel/CheckinForm';
import { LogEntryRow } from '../log/LogEntryRow';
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

  it('a field opened with text counts only once it is typed in, then even typed back: that may undo a save', async () => {
    const user = userEvent.setup();
    render(<Form saved="milk" />);
    const line = screen.getByLabelText('line');
    await user.click(line);
    expect(hasUnsaved()).toBe(false);
    await user.type(line, 's');
    expect(hasUnsaved()).toBe(true);
    await user.type(line, '{Backspace}');
    expect(hasUnsaved()).toBe(true);
    await user.clear(line); // deleted text is an edit too
    expect(hasUnsaved()).toBe(true);
  });

  it('a field typed in and saved, then come back to and emptied, counts: the old text would return', async () => {
    const user = userEvent.setup();
    render(<Form />); // a form that keeps its text once saved looks the same here: nothing tells them apart
    const note = screen.getByLabelText('note');
    await user.type(note, 'x');
    await user.tab();
    await user.clear(note);
    expect(hasUnsaved()).toBe(true);
    await user.tab();
    await user.click(note); // coming back once more doesn't forget it
    expect(hasUnsaved()).toBe(true);
  });

  it('text left in a closed dialog was sent or dropped', () => {
    const form = (open: boolean) => (
      <dialog open={open}>
        <textarea aria-label="lines" />
      </dialog>
    );
    const { rerender } = render(form(true));
    fireEvent.input(screen.getByLabelText('lines'), { target: { value: 'milk' } });
    expect(hasUnsaved()).toBe(true);
    rerender(form(false));
    expect(hasUnsaved()).toBe(false);
  });

  it('a field that opened with text and was sent is clean once its form clears it', async () => {
    const user = userEvent.setup();
    render(<Form saved="put back" />);
    await user.type(screen.getByLabelText('line'), ', edited');
    expect(hasUnsaved()).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Submit' }));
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

describe('words no typed field holds', () => {
  let stop = () => {};
  beforeEach(() => {
    stop = trackTyping();
  });
  afterEach(() => stop());

  it('a token shown once, until it is put away', () => {
    const { unmount } = render(<TokenReveal token="ap_test" onDone={() => {}} />);
    expect(hasUnsaved()).toBe(true);
    expect(unsavedSpot()).toBe(screen.getByLabelText('Shortcut token'));
    unmount();
    expect(hasUnsaved()).toBe(false);
  });

  it('a log edit whose editor closed, until the entry holds it', async () => {
    const user = userEvent.setup();
    const row = (text: string) => (
      <LogEntryRow
        entry={{ id: 'e1', createdAt: 0, text } as LogEntry}
        onSave={() => {}}
        onTogglePrivate={() => {}}
      />
    );
    const { rerender } = render(row('milk'));
    await user.click(screen.getByTitle('Edit this entry'));
    await user.type(screen.getByLabelText('Edit entry'), ' and eggs{Enter}');
    expect(hasUnsaved()).toBe(true);
    expect(unsavedSpot()).toBe(screen.getByTitle('Edit this entry'));
    expect(unsavedSpot()!.textContent).toBe('milk and eggsNot saved yet');
    await user.click(screen.getByTitle('Edit this entry')); // opened again, nothing typed
    expect(hasUnsaved()).toBe(true);
    expect(unsavedSpot()).toBe(screen.getByLabelText('Edit entry'));
    await user.keyboard('{Enter}');
    rerender(row('milk and eggs'));
    expect(hasUnsaved()).toBe(false);
    expect(screen.queryByText('Not saved yet')).toBeNull();
  });

  it('a log edit gives way to another device’s edit', async () => {
    const user = userEvent.setup();
    const row = (text: string) => (
      <LogEntryRow
        entry={{ id: 'e1', createdAt: 0, text } as LogEntry}
        onSave={() => {}}
        onTogglePrivate={() => {}}
      />
    );
    const { rerender } = render(row('milk'));
    await user.click(screen.getByTitle('Edit this entry'));
    await user.type(screen.getByLabelText('Edit entry'), ' and eggs{Enter}');
    rerender(row('oat milk'));
    expect(screen.getByTitle('Edit this entry').textContent).toBe('oat milk');
    expect(hasUnsaved()).toBe(false);
  });

  it('a night check-in’s note hidden by Less, until it is saved', async () => {
    const user = userEvent.setup();
    render(<CheckinForm checkin={null} onPatch={async () => {}} />);
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.type(screen.getByLabelText('Note'), 'slept badly');
    await user.click(screen.getByRole('button', { name: 'Less' }));
    const note = screen.getByLabelText<HTMLTextAreaElement>('Note');
    expect(note.closest('[hidden]')).not.toBeNull();
    expect(hasUnsaved()).toBe(true);
    expect(unsavedSpot()).toBe(note);
    // what "Show me" opens it through
    const toggle = screen.getByRole('button', { name: 'More' });
    expect(toggle.getAttribute('aria-controls')).toBe(note.closest('[hidden]')!.id);
    await user.click(toggle);
    expect(note.closest('[hidden]')).toBeNull();
    expect(note.value).toBe('slept badly');
    await user.click(screen.getByRole('button', { name: 'Save note' }));
    await user.click(screen.getByRole('button', { name: 'Less' }));
    expect(screen.queryByLabelText('Note')).toBeNull();
    expect(hasUnsaved()).toBe(false);
  });

  it('a night check-in tap whose save failed', async () => {
    const user = userEvent.setup();
    render(<CheckinForm checkin={null} onPatch={() => Promise.reject(new Error('down'))} />);
    expect(hasUnsaved()).toBe(false);
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.click(within(screen.getByRole('radiogroup', { name: /^Mood/ })).getByText('3'));
    await screen.findByText(/Couldn’t save the check-in/);
    expect(hasUnsaved()).toBe(true);
  });
});

// The same, through the real app (its bar does the listening).
describe('a sitting’s review', () => {
  const open = async (
    api = createStubClient({ seed: true, storageKey: `up-${Math.random()}` }),
  ) => {
    const id = (await api.listSittings()).find((s) => s.problemSlug === 'two-sum')!.id;
    renderApp({ api, path: `/recruiting/sittings/${id}` });
    return screen.findByLabelText('Tags');
  };
  it('a mistake typed in and then moved up by removing the one before it', async () => {
    const user = userEvent.setup();
    const api = createStubClient({ seed: true, storageKey: `up-${Math.random()}` });
    const { id } = (await api.listSittings()).find((s) => s.problemSlug === 'two-sum')!;
    await api.setSittingReview(id, {
      insight: null,
      mistakes: ['off by one'],
      howItWent: null,
      tags: [],
      draftUsed: false,
    });
    await open(api);
    expect(hasUnsaved()).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Add a mistake' }));
    await user.type(screen.getByLabelText('Mistake 2'), 'missed the empty case');
    await user.click(screen.getByRole('button', { name: 'Remove mistake 1' }));
    expect(screen.getByLabelText<HTMLTextAreaElement>('Mistake 1').value).toBe(
      'missed the empty case',
    );
    expect(hasUnsaved()).toBe(true);
  });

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
