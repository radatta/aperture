import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { LogEntry } from '@aperture/shared';
import { cx } from '../../lib/cx';
import { fmtTime } from '../../lib/format';
import { LockIcon, PencilIcon } from '../../components/icons';
import { Text } from '../../components/Text';
import { useAutoGrow } from '../capture/useAutoGrow';
import { useUnsaved } from '../update/typedFields';

// A single timestamped log line with light inline edit (typo fixes). No backdating — the timestamp
// is fixed at capture; only the text is editable.
//
// The row used to be a bare <button> with no hover state, so nothing on the page suggested an entry
// could be corrected at all. Now the row lifts on hover and a pencil fades in.
//
// The lock is always visible (phones have no hover) and works on any entry, old or new: a private
// entry still reads normally here; only the MCP tools withhold its text (docs/areas/log).
export function LogEntryRow({
  entry,
  onSave,
  onTogglePrivate,
}: {
  entry: LogEntry;
  onSave: (text: string) => void;
  onTogglePrivate: () => void;
}) {
  const isPrivate = entry.private === true;
  // An optimistic row (just captured, not yet saved) has no server id to toggle or edit.
  const saving = entry.id.startsWith('tmp-');
  const textId = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [opened, setOpened] = useState(''); // what the editor opened on: still that at the end = nothing to write
  const ref = useRef<HTMLTextAreaElement>(null);
  // An edit sent and not stored yet. If its save fails, only this row still holds it, so the row says so. It ends
  // when the stored text is the edit, or is none of the texts the edit was made over (another device's edit).
  const [sent, setSent] = useState<{ text: string; over: string[] } | null>(null);
  if (sent !== null && (entry.text === sent.text || !sent.over.includes(entry.text))) setSent(null);
  const row = useRef<HTMLButtonElement>(null);
  useUnsaved(sent !== null, editing ? ref : row);
  // Same growing-field behaviour as capture, from the same hook — the old `rows` heuristic guessed
  // line count from character count, which is wrong the moment the column isn't 60ch.
  useAutoGrow(ref, editing ? draft : '');

  // On the text as it is now: another device may have edited the entry since this row mounted.
  function open() {
    const text = sent?.text ?? entry.text;
    setDraft(text);
    setOpened(text);
    setEditing(true);
  }

  // Enter and Escape close the editor with the focus still in it: the row takes it, not <body>. A tap away has
  // already put it somewhere.
  const refocus = useRef(false);
  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    if (document.activeElement === document.body) row.current?.focus({ preventScroll: true });
  }, [editing]);

  function commit(enter: boolean) {
    const value = draft.trim();
    setEditing(false);
    // Compared with what it opened on, not with `entry.text`: that may have changed under the open editor, and
    // would be overwritten by a tap away. Nothing typed writes nothing, but Enter sends an edit not stored yet
    // again: its save may have failed.
    if (!value || (value === opened.trim() && !(enter && sent !== null))) return;
    setSent({ text: value, over: [...(sent ? [...sent.over, sent.text] : []), entry.text] });
    onSave(value);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (e.repeat) return; // held down, it would open the row it just closed and send the edit again
      refocus.current = true;
      commit(true);
    } else if (e.key === 'Escape') {
      refocus.current = true;
      setEditing(false);
    }
  }

  return (
    <li className="group flex gap-3 py-2">
      {/* fixed and non-wrapping: "10:46 PM" broke onto two lines in the old w-16 column */}
      <div className="w-[4.5rem] shrink-0 pt-0.5">
        <Text size="xs" tone="subtle" tabular className="whitespace-nowrap">
          {fmtTime(entry.createdAt)}
        </Text>
      </div>
      {editing ? (
        <textarea
          ref={ref}
          autoFocus
          rows={1}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => commit(false)}
          onKeyDown={onKeyDown}
          aria-label="Edit entry"
          className="min-w-0 flex-1 resize-none rounded-lg border border-line bg-surface px-2 py-1 text-ink outline-none focus:border-teal"
        />
      ) : (
        <button
          ref={row}
          type="button"
          onClick={open}
          disabled={saving}
          title="Edit this entry"
          className="-mx-2 flex min-w-0 flex-1 items-start gap-2 rounded-lg px-2 py-0.5 text-left transition enabled:hover:bg-panel disabled:cursor-default disabled:opacity-70"
        >
          <span className="flex min-w-0 flex-1 flex-col">
            <Text id={textId} className="whitespace-pre-wrap break-words">
              {sent?.text ?? entry.text}
            </Text>
            {sent !== null && (
              <Text size="xs" tone="muted">
                Not saved yet
              </Text>
            )}
          </span>
          {/* focus-within too, or the affordance never shows for anyone arriving by keyboard */}
          <PencilIcon
            size={13}
            className="mt-1 shrink-0 text-ink-subtle opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100"
          />
        </button>
      )}
      <button
        type="button"
        onClick={onTogglePrivate}
        disabled={saving}
        aria-pressed={isPrivate}
        aria-label="Private entry"
        // the row's text tells a rotor full of identical "Private entry" buttons apart
        aria-describedby={editing ? undefined : textId}
        title={
          isPrivate
            ? 'Private — hidden from Claude. Tap to make it public'
            : 'Make private — hidden from Claude'
        }
        className={cx(
          '-my-1 flex min-h-8 min-w-8 shrink-0 items-center justify-center rounded-lg transition hover:bg-panel disabled:opacity-20',
          isPrivate
            ? 'text-teal'
            : 'text-ink-subtle opacity-60 hover:opacity-100 focus-visible:opacity-100',
        )}
      >
        {/* filled when private: colour alone barely tells the two apart in dark mode */}
        <LockIcon size={14} filled={isPrivate} />
      </button>
    </li>
  );
}
