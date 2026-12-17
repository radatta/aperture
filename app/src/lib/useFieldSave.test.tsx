import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useFieldSave } from './useFieldSave';

afterEach(() => vi.restoreAllMocks());

// Every save is held until the test answers it: dev can't order two responses, or roll a day.
function field(initial: { stored: string; scope?: string }) {
  const sent: {
    text: string;
    scope?: string;
    ok: () => Promise<void>;
    fail: () => Promise<void>;
  }[] = [];
  let server = initial.stored; // what a fresh read answers
  const reread = vi.fn(() => Promise.resolve(server));
  const { result, rerender } = renderHook(
    ({ stored, scope }: { stored: string; scope?: string }) =>
      useFieldSave<string>({
        scope,
        stored,
        parse: (text) => {
          const t = text.trim();
          return t === 'bad' ? { error: 'Not that.' } : { value: t, text: t };
        },
        save: (text) =>
          new Promise<void>((resolve, reject) => {
            sent.push({
              text,
              scope,
              ok: () => act(async () => resolve()),
              fail: () => act(async () => reject(new Error('503'))),
            });
          }),
        reread,
      }),
    { initialProps: initial },
  );
  const now = { ...initial };
  return {
    sent,
    reread,
    f: () => result.current,
    type: (text: string) => act(() => result.current.onChange(text)),
    blur: () => act(() => result.current.onBlur()),
    enter: () => act(() => result.current.saveNow()),
    put: (text: string) => act(() => result.current.put(text)),
    show: (next: { stored?: string; scope?: string }) => {
      Object.assign(now, next);
      if (next.stored !== undefined) server = next.stored;
      rerender({ ...now });
    },
    elsewhere: (stored: string) => (server = stored), // changed on the server, not yet on this screen
    online: () => act(async () => void window.dispatchEvent(new Event('online'))),
  };
}
const texts = (h: ReturnType<typeof field>) => h.sent.map((s) => s.text);

describe('useFieldSave', () => {
  it('untouched, or typed back to what is stored, it writes nothing and follows the stored value', () => {
    const h = field({ stored: '5' });
    h.blur();
    h.enter();
    h.show({ stored: '8' });
    expect(h.f().text).toBe('8');
    h.blur();
    h.type('9');
    h.type('8');
    h.blur();
    expect(h.sent).toEqual([]);
    h.show({ stored: '6' }); // not held by the text typed back
    expect(h.f().text).toBe('6');
  });

  it('a blur after Enter sends once; the text stays through the save, then follows the stored value', async () => {
    const h = field({ stored: '5' });
    h.type('9');
    h.enter();
    h.blur();
    expect(texts(h)).toEqual(['9']);
    await h.sent[0]!.ok();
    expect(h.f().text).toBe('9'); // saved, the stored value not re-read yet: never a flash of the old one
    h.show({ stored: '9' });
    h.show({ stored: '3' });
    expect(h.f().text).toBe('3');
  });

  it('a value that doesn’t parse says why, keeps the text and offers no retry', () => {
    const h = field({ stored: '5' });
    h.type('bad');
    h.blur();
    expect(h.f()).toMatchObject({ text: 'bad', error: 'Not that.', canRetry: false });
    h.type('5');
    h.blur();
    expect(h.f()).toMatchObject({ text: '5', error: null });
    expect(h.sent).toEqual([]);
  });

  it('a failed save keeps the text and says so; a blur or Try again sends it again', async () => {
    const h = field({ stored: '5' });
    h.type('9');
    h.blur();
    await h.sent[0]!.fail();
    expect(h.f()).toMatchObject({ text: '9', canRetry: true });
    expect(h.f().error).toMatch(/^Not saved\. /);
    h.blur();
    expect(h.f().canRetry).toBe(true); // the button stays under the finger while it is sent
    await h.sent[1]!.fail();
    h.enter();
    await h.sent[2]!.ok();
    expect(texts(h)).toEqual(['9', '9', '9']);
    expect(h.f()).toMatchObject({ text: '9', error: null });
  });

  it('a late response never replaces newer text', async () => {
    const h = field({ stored: '5' });
    h.type('9');
    h.blur();
    h.type('12');
    h.blur();
    h.type('7');
    h.blur();
    expect(texts(h)).toEqual(['9']); // one at a time
    await h.sent[0]!.ok();
    h.show({ stored: '9' });
    expect(h.f().text).toBe('7');
    expect(texts(h)).toEqual(['9', '7']); // the newest waiting text, not each one
    h.type('70'); // typing on while it saves
    await h.sent[1]!.ok();
    h.show({ stored: '7' });
    expect(h.f()).toMatchObject({ text: '70', error: null });
    h.blur();
    await h.sent[2]!.fail();
    h.blur(); // over what the last save stored, so a plain blur may retry it
    expect(texts(h)).toEqual(['9', '7', '70', '70']);
  });

  it('typing the stored value back while a save is in flight still saves it', async () => {
    const h = field({ stored: '5' });
    h.type('9');
    h.blur();
    h.type('5');
    h.blur();
    await h.sent[0]!.ok();
    expect(texts(h)).toEqual(['9', '5']);
  });

  it('a failed save the stored value has since reached is settled', async () => {
    const h = field({ stored: '5' });
    h.type('9');
    h.blur();
    await h.sent[0]!.fail(); // it landed; only its answer was lost
    h.show({ stored: '9' });
    expect(h.f()).toMatchObject({ text: '9', error: null });
    h.show({ stored: '4' });
    expect(h.f().text).toBe('4');
  });

  it('a preset is typed and saved in one tap', () => {
    const h = field({ stored: '' });
    h.type('3');
    h.put('6');
    h.blur();
    expect(texts(h)).toEqual(['6']);
  });

  it('offline it says so, and a reconnect sends it with no tap', async () => {
    const offline = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const h = field({ stored: '5' });
    h.type('9');
    h.blur();
    await h.sent[0]!.fail();
    expect(h.f().error).toContain('offline');
    offline.mockReturnValue(true);
    await h.online();
    expect(texts(h)).toEqual(['9', '9']);
    await h.sent[1]!.ok();
    expect(h.f().error).toBeNull();
  });

  it('a reconnect never saves over a newer value', async () => {
    const h = field({ stored: '5' });
    h.type('9');
    h.blur();
    await h.sent[0]!.fail();
    h.elsewhere('12'); // changed on another device while this one was offline
    await h.online();
    expect(h.reread).toHaveBeenCalledTimes(1);
    expect(h.sent).toHaveLength(1);
    h.show({ stored: '12' }); // the re-read reaches the screen
    expect(h.f()).toMatchObject({ text: '9', canRetry: true });
    expect(h.f().error).toContain('changed somewhere else');
    h.blur();
    expect(h.sent).toHaveLength(1); // nor does leaving the field
    h.enter(); // a person asked
    expect(texts(h)).toEqual(['9', '9']);
  });

  it('a reconnect whose re-read fails sends nothing and keeps the text', async () => {
    const h = field({ stored: '5' });
    h.type('9');
    h.blur();
    await h.sent[0]!.fail();
    h.reread.mockRejectedValueOnce(new Error('503'));
    await h.online();
    expect(h.sent).toHaveLength(1);
    expect(h.f()).toMatchObject({ text: '9', canRetry: true });
  });

  it('a reconnect never saves one day’s text on the next', async () => {
    const h = field({ stored: '', scope: 'mon' });
    h.type('ship it');
    h.blur();
    await h.sent[0]!.fail();
    h.show({ stored: '', scope: 'tue' });
    await h.online();
    h.blur();
    expect(h.sent).toHaveLength(1);
    expect(h.f()).toMatchObject({ text: 'ship it', canRetry: true });
    expect(h.f().error).toContain('new day');
    h.enter();
    expect(h.sent.map((s) => s.scope)).toEqual(['mon', 'tue']);
  });

  it('text typed before the day rolled over waits for a person; one already on its way keeps its day', async () => {
    const h = field({ stored: '', scope: 'mon' });
    h.type('a');
    h.blur();
    h.type('b');
    h.blur(); // waiting behind the first
    h.show({ stored: '', scope: 'tue' });
    await h.sent[0]!.ok();
    expect(h.sent.map((s) => [s.text, s.scope])).toEqual([
      ['a', 'mon'],
      ['b', 'mon'],
    ]);
    await h.sent[1]!.ok();
    expect(h.f().text).toBe(''); // saved to Monday: Tuesday shows its own

    h.type('c');
    h.show({ stored: '', scope: 'wed' });
    h.blur();
    expect(h.sent).toHaveLength(2);
    expect(h.f()).toMatchObject({ text: 'c', canRetry: true });
  });
});
