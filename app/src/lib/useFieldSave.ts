import { useEffect, useReducer, useState } from 'react';

// The one way a field saves when you leave it (docs/product/CONVENTIONS.md → Fields that save on blur).
// Untouched, it shows the stored value and writes nothing, so leaving it can't put an old value back over a newer
// one. Typed, the text stays on screen until it is stored: a save that fails says so and keeps it. A save that was
// tried outlives its page: it still goes when the connection is back, and coming back to the field shows it with its
// error. Closing the app loses it. Text that was never sent goes with the page.

type Parsed<T> = { value: T; text: string } | { error: string }; // text: the value as the field shows it

interface Options<T> {
  id: string; // the field, one of a kind in the app: a save not stored is kept under it while its page is closed
  scope?: string; // what the text belongs to: the day, for a day's field
  stored: string; // the stored value, as `parse` would show it
  parse: (text: string) => Parsed<T>;
  save: (value: T) => Promise<unknown>;
  reread: () => Promise<string | null>; // the stored value, fresh from the server; null: what it belongs to is gone
}

// Text typed and not sent.
interface Draft {
  text: string;
  scope: string | undefined; // when it was typed, whatever an unsaved text before it belonged to
  invalid: string | null; // why it doesn't parse
  late: boolean; // left on a later day than it was typed for: a person says whether it still goes
}

// A save that was tried.
interface Sent<T> {
  text: string; // as typed
  value: T;
  as: string; // the value as the field shows it
  scope: string | undefined;
  over: string; // the stored value it was typed over
  state: 'saving' | 'saved' | 'failed';
  failed: { offline: boolean } | null; // stays through the next try, with its Try again still under the finger
  run: () => Promise<unknown>; // holds its own day: a day's text saves to the day it was typed for
}

// One field. It outlives its page while the last save isn't stored.
interface FieldState<T> {
  opts: Options<T>; // as last rendered
  draft: Draft | null;
  sent: Sent<T> | null; // the last one
  flight: Sent<T> | null; // one save at a time
  waiting: Sent<T>[]; // the newest per scope
  render: (() => void) | null; // null while its page is closed
  online: () => void;
}
type Kept = Pick<FieldState<unknown>, 'online' | 'sent' | 'waiting'>;
const kept = new Map<string, Kept>(); // fields whose page closed with a save not stored
const runKept = () => kept.forEach((f) => f.online());
function keep(id: string, f: Kept) {
  if (!kept.size) window.addEventListener('online', runKept);
  kept.set(id, f);
}
function drop(id: string) {
  if (kept.delete(id) && !kept.size) window.removeEventListener('online', runKept);
}
export const hasKeptText = () => kept.size > 0;
// What the field belonged to was deleted: nothing left to save to.
export function giveUpKept(gone: (id: string) => boolean) {
  for (const [id, f] of [...kept].filter(([id]) => gone(id))) {
    f.sent = null;
    f.waiting = [];
    drop(id);
  }
}
export const resetFieldSaves = () => [...kept.keys()].forEach(drop); // tests (app/src/test/setup.ts)

export interface FieldSave {
  text: string;
  error: string | null;
  canRetry: boolean; // the save failed, so "Try again" applies; a value that doesn't parse has to be changed
  onChange: (text: string) => void;
  onBlur: () => void;
  saveNow: () => void; // Enter and Try again: a person asked, so it saves even over a newer value
  put: (text: string) => void; // a preset: typed and saved in one tap
}

export function useFieldSave<T>(opts: Options<T>): FieldSave {
  const [, render] = useReducer((n: number) => n + 1, 0);
  const [f] = useState<FieldState<T>>(
    () =>
      (kept.get(opts.id) as FieldState<T> | undefined) ?? {
        opts,
        draft: null,
        sent: null,
        flight: null,
        waiting: [],
        render: null,
        online: () => {},
      },
  );
  f.opts = opts;

  // Done with a save once the stored value shows it, or has moved on since it was saved. Not one that failed putting the
  // old value back (`unsure`, below): the stored value here can't tell that it landed.
  const last = f.sent;
  if (
    last &&
    ((last.state === 'saved' && (opts.stored !== last.over || opts.scope !== last.scope)) ||
      (last.state !== 'saving' &&
        opts.scope === last.scope &&
        opts.stored === last.as &&
        !(last.state === 'failed' && last.over === last.as)))
  )
    f.sent = null;

  const changed = () => {
    if (f.render) f.render();
    else if (!f.sent || f.sent.state === 'saved') drop(opts.id); // stored while its page was closed
  };

  function onChange(text: string) {
    // One held as late has said so: typing on is today's.
    const open = f.draft && !f.draft.late ? f.draft : null;
    f.draft = { ...(open ?? { scope: f.opts.scope, invalid: null, late: false }), text };
    changed();
  }

  function send(text: string, value: T, as: string) {
    const { scope, stored, save } = f.opts;
    const ahead = [...(f.flight ? [f.flight] : []), ...f.waiting]
      .filter((s) => s.scope === scope)
      .at(-1);
    const failed = f.sent?.failed ?? null;
    // A save that failed may have landed with only its answer lost: typing the old value back is sent over it. Offline it
    // never left.
    const unsure = f.sent?.state === 'failed' && f.sent.scope === scope && !f.sent.failed?.offline;
    if (!ahead && !unsure && as === stored) {
      f.sent = null; // back to what is stored: nothing to write
    } else if (ahead?.as === as) {
      f.sent = Object.assign(ahead, { text, failed }); // already on its way
    } else {
      const over = ahead?.over ?? stored;
      f.sent = { text, value, as, scope, over, state: 'saving', failed, run: () => save(value) };
      f.waiting = [...f.waiting.filter((s) => s.scope !== scope), f.sent];
    }
    changed();
    pump();
  }

  function pump() {
    if (f.flight) return;
    const next = f.waiting.shift();
    if (!next) return;
    f.flight = next;
    const settle = (ok: boolean) => {
      f.flight = null;
      next.state = ok ? 'saved' : 'failed';
      next.failed = ok ? null : { offline: !navigator.onLine };
      // A newer one is waiting: it now stands over what this one stored.
      if (ok && f.sent && f.sent !== next && f.sent.scope === next.scope) f.sent.over = next.as;
      changed();
      pump();
    };
    next.run().then(
      () => settle(true),
      () => settle(false),
    );
  }

  const resend = (s: Sent<T>) => send(s.text, s.value, s.as);
  function submit(draft: Draft) {
    const parsed = f.opts.parse(draft.text);
    if ('error' in parsed) {
      f.draft = { ...draft, invalid: parsed.error };
      return changed();
    }
    f.draft = null;
    send(draft.text, parsed.value, parsed.text);
  }
  // Changed elsewhere, or a new day, since it was typed: only a person may save it now.
  const moved = (s: Sent<T>) => s.scope !== f.opts.scope || s.over !== f.opts.stored;

  function onBlur() {
    if (f.draft && f.draft.scope !== f.opts.scope) {
      f.draft = { ...f.draft, late: true, invalid: null };
      changed();
    } else if (f.draft) submit(f.draft);
    else f.online(); // nothing typed since it failed: no person asked, so the fresh read comes first
  }

  function saveNow() {
    if (f.draft) submit(f.draft);
    else if (f.sent?.state === 'failed') resend(f.sent);
  }

  function put(text: string) {
    onChange(text);
    saveNow();
  }

  // Back online, or a failed field left again: send it again by itself, but only over the value it was typed over. Read
  // fresh first, since the value on screen may be as old as the dropped connection.
  f.online = () => {
    const s = f.sent;
    // With the page closed the stored value here stopped being updated: only the fresh read can say it moved.
    if (s?.state !== 'failed' || s.scope !== f.opts.scope || (f.render && moved(s))) return;
    f.opts.reread().then(
      (stored) => {
        if (f.sent !== s) return; // sent again, or given up, meanwhile
        if (stored === null || s.as === stored)
          f.sent = null; // nothing left to save to, or it had landed and only its answer was lost
        else if (s.over === stored && s.scope === f.opts.scope) {
          f.opts = { ...f.opts, stored };
          return resend(s);
        }
        changed();
      },
      () => {
        if (f.sent !== s) return;
        s.failed = { offline: !navigator.onLine };
        changed();
      },
    );
  };
  const { id } = opts;
  useEffect(() => {
    drop(id);
    f.render = render;
    const run = () => f.online();
    window.addEventListener('online', run);
    return () => {
      window.removeEventListener('online', run);
      f.render = null;
      f.draft = null; // never sent
      if (f.sent && f.sent.state !== 'saved') keep(id, f);
    };
  }, [id, f]);

  const { draft, sent } = f;
  return {
    text: draft?.text ?? sent?.text ?? opts.stored,
    error: draft?.invalid ?? (draft?.late ? NEW_DAY : sent?.failed ? why(sent, opts) : null),
    canRetry: !draft?.invalid && (draft?.late || Boolean(sent?.failed)),
    onChange,
    onBlur,
    saveNow,
    put,
  };
}

const NEW_DAY = 'Not saved: a new day started since you typed this. Try again to save it to today.';

function why(s: Sent<unknown>, now: { scope?: string; stored: string }): string {
  if (s.state === 'failed' && s.scope !== now.scope) return NEW_DAY;
  if (s.state === 'failed' && s.over !== now.stored)
    return 'Not saved: this was changed somewhere else since. Try again to save yours over it.';
  return s.failed?.offline
    ? 'Not saved: you’re offline. It saves when you’re back, if you keep the app open.'
    : 'Not saved. Check your connection and try again.';
}
