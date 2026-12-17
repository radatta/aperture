import { useEffect, useReducer, useRef } from 'react';

// The one way a field saves when you leave it (docs/product/CONVENTIONS.md → Fields that save on blur).
// Untouched, it shows the stored value and writes nothing, so leaving it can't put an old value back over a newer
// one. Typed, the text stays on screen until it is stored: a save that fails says so and keeps it.

type Parsed<T> = { value: T; text: string } | { error: string }; // text: the value as the field shows it

interface Options<T> {
  scope?: string; // what the text belongs to: the day, for a day's field
  stored: string; // the stored value, as `parse` would show it
  parse: (text: string) => Parsed<T>;
  save: (value: T) => Promise<unknown>;
  reread: () => Promise<string>; // the stored value, fresh from the server
}

interface Edit {
  text: string;
  scope: string | undefined;
  over: string; // the stored value it was typed over
  state: 'typing' | 'invalid' | 'saving' | 'saved' | 'failed';
  as: string | null; // what it was sent as, once sent
  problem: { invalid: string } | { offline: boolean } | null;
}

interface Send {
  edit: Edit;
  text: string;
  scope: string | undefined;
  run: () => Promise<unknown>; // holds its own day: a day's text saves to the day it was typed for
}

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
  const latest = useRef(opts);
  latest.current = opts;
  const edit = useRef<Edit | null>(null);
  const flight = useRef<Send | null>(null); // one save at a time
  const waiting = useRef<Send[]>([]); // the newest text per scope

  // Done with an edit once the stored value shows it, or has moved on since it was saved.
  const e = edit.current;
  if (
    e &&
    ((e.state === 'saved' && (opts.stored !== e.over || opts.scope !== e.scope)) ||
      ((e.state === 'saved' || e.state === 'failed') &&
        opts.scope === e.scope &&
        opts.stored === e.as))
  )
    edit.current = null;

  const set = (next: Edit | null) => {
    edit.current = next;
    render();
  };
  // Changed elsewhere, or a new day, since it was typed: only a person may save it now.
  const moved = (x: Edit) => x.scope !== latest.current.scope || x.over !== latest.current.stored;

  function onChange(text: string) {
    const prev = edit.current;
    const { scope, stored } = latest.current;
    const base = prev ?? { scope, over: stored, problem: null };
    set({
      text,
      scope: base.scope,
      over: base.over,
      problem: base.problem,
      state: 'typing',
      as: null,
    });
  }

  function submit() {
    const { scope, stored, parse, save } = latest.current;
    const typed = edit.current;
    if (!typed) return;
    const parsed = parse(typed.text);
    if ('error' in parsed)
      return set({ ...typed, state: 'invalid', problem: { invalid: parsed.error } });
    const { value, text } = parsed;
    const sent = [...(flight.current ? [flight.current] : []), ...waiting.current].filter(
      (s) => s.scope === scope,
    );
    const newest = sent.at(-1);
    if (!newest && text === stored) return set(null); // back to what is stored: nothing to write
    const over = typed.scope === scope && newest ? typed.over : stored;
    // A failed save's line stays up until this one settles, with its Try again still under the finger.
    const problem = typed.problem && 'offline' in typed.problem ? typed.problem : null;
    const next: Edit = { ...typed, scope, over, problem, state: 'saving', as: text };
    set(next);
    if (newest?.text === text) {
      newest.edit = next; // already on its way
      return;
    }
    waiting.current = [
      ...waiting.current.filter((s) => s.scope !== scope),
      { edit: next, text, scope, run: () => save(value) },
    ];
    pump();
  }

  function pump() {
    if (flight.current) return;
    const send = waiting.current.shift();
    if (!send) return;
    flight.current = send;
    const settle = (ok: boolean) => {
      flight.current = null;
      const now = edit.current;
      if (now === send.edit)
        set(
          ok
            ? { ...now, state: 'saved', problem: null }
            : { ...now, state: 'failed', problem: { offline: !navigator.onLine } },
        );
      // Newer text was typed meanwhile: it now stands over what this save stored.
      else if (ok && now && now.scope === send.scope) now.over = send.text;
      pump();
    };
    send.run().then(
      () => settle(true),
      () => settle(false),
    );
  }

  function onBlur() {
    const x = edit.current;
    if (x?.state === 'typing' && x.scope !== latest.current.scope)
      return set({ ...x, state: 'failed', problem: { offline: false } });
    if (x?.state === 'typing' || x?.state === 'invalid' || (x?.state === 'failed' && !moved(x)))
      submit();
  }

  function saveNow() {
    const x = edit.current;
    if (x && x.state !== 'saving' && x.state !== 'saved') submit();
  }

  function put(text: string) {
    onChange(text);
    submit();
  }

  // Back online: send it again by itself, but only over the value it was typed over. Read fresh first, since the
  // value on screen may be as old as the dropped connection.
  const onOnline = useRef(() => {});
  onOnline.current = () => {
    const x = edit.current;
    if (x?.state !== 'failed' || moved(x)) return;
    latest.current.reread().then(
      (stored) => {
        if (edit.current === x && x.over === stored && x.scope === latest.current.scope) submit();
        else render();
      },
      () => edit.current === x && set({ ...x, problem: { offline: !navigator.onLine } }),
    );
  };
  useEffect(() => {
    const run = () => onOnline.current();
    window.addEventListener('online', run);
    return () => window.removeEventListener('online', run);
  }, []);

  const shown = edit.current;
  const problem = shown?.problem ?? null;
  return {
    text: shown?.text ?? opts.stored,
    error:
      shown && problem
        ? message(problem, shown.state === 'failed' ? why(shown, opts) : null)
        : null,
    canRetry: problem !== null && 'offline' in problem,
    onChange,
    onBlur,
    saveNow,
    put,
  };
}

const why = (x: Edit, now: { scope?: string; stored: string }) =>
  x.scope !== now.scope
    ? 'Not saved: a new day started since you typed this. Try again to save it to today.'
    : x.over !== now.stored
      ? 'Not saved: this was changed somewhere else since. Try again to save yours over it.'
      : null;

function message(problem: NonNullable<Edit['problem']>, changed: string | null): string {
  if ('invalid' in problem) return problem.invalid;
  if (changed) return changed;
  return problem.offline
    ? 'Not saved: you’re offline. It saves when you’re back, if you keep this open.'
    : 'Not saved. Check your connection and try again.';
}
