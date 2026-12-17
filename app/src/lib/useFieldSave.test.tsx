import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { giveUpKept, hasKeptText, useFieldSave } from './useFieldSave';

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
  const reread = vi.fn((): Promise<string | null> => Promise.resolve(server));
  const now = { ...initial };
  const open = () =>
    renderHook(
      ({ stored, scope }: { stored: string; scope?: string }) =>
        useFieldSave<string>({
          id: 'test',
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
      { initialProps: { ...now } },
    );
  let page = open();
  let shown = true; // false: its page is closed
  return {
    sent,
    reread,
    f: () => page.result.current,
    type: (text: string) => act(() => page.result.current.onChange(text)),
    blur: () => act(() => page.result.current.onBlur()),
    blurAgain: () => act(async () => page.result.current.onBlur()), // over a failed save: it reads fresh first
    enter: () => act(() => page.result.current.saveNow()),
    put: (text: string) => act(() => page.result.current.put(text)),
    show: (next: { stored?: string; scope?: string }) => {
      Object.assign(now, next);
      if (next.stored !== undefined) server = next.stored;
      if (shown) page.rerender({ ...now });
    },
    leave: () => {
      page.unmount();
      shown = false;
    },
    back: () => {
      page = open();
      shown = true;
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
    await h.blurAgain();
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
    await h.blurAgain(); // over what the last save stored, so a plain blur may retry it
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
    let answer!: (stored: string) => void;
    h.reread.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    await h.online();
    h.show({ stored: '', scope: 'tue' }); // the day rolls over while the re-read is out
    await act(async () => answer(''));
    expect(h.sent).toHaveLength(1);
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

  describe('the page closed with its text unsaved', () => {
    it('a save that failed, before or after leaving, goes once back online, to the day it was typed for', async () => {
      for (const when of ['before', 'after'] as const) {
        const h = field({ stored: '5', scope: 'mon' });
        h.type('9');
        h.blur();
        if (when === 'before') await h.sent[0]!.fail();
        h.leave();
        if (when === 'after') await h.sent[0]!.fail();
        await h.online();
        expect(h.sent.map((s) => [s.text, s.scope])).toEqual([
          ['9', 'mon'],
          ['9', 'mon'],
        ]);
        await h.sent[1]!.ok();
        await h.online();
        expect(h.sent).toHaveLength(2); // stored, so done with
        h.show({ stored: '9' });
        h.back();
        expect(h.f()).toMatchObject({ text: '9', error: null });
        h.leave();
      }
    });

    it('a newer text waiting behind the one on its way is the one resent', async () => {
      const h = field({ stored: '5' });
      h.type('9');
      h.blur();
      h.type('12');
      h.blur();
      h.leave();
      await h.sent[0]!.ok();
      h.elsewhere('9'); // what the first save stored
      await h.sent[1]!.fail();
      await h.online();
      await h.sent[2]!.fail(); // still no connection
      await h.online();
      expect(texts(h)).toEqual(['9', '12', '12', '12']);
    });

    it('coming back shows the text with its error, and typing on replaces it', async () => {
      const h = field({ stored: '5' });
      h.type('9');
      h.blur();
      h.leave();
      await h.sent[0]!.fail();
      h.back();
      expect(h.f()).toMatchObject({ text: '9', canRetry: true });
      h.type('7');
      h.blur();
      await h.sent[1]!.ok();
      await h.online();
      expect(texts(h)).toEqual(['9', '7']); // the 9 never goes after it
    });

    it('never goes over a newer value; coming back says so', async () => {
      const h = field({ stored: '5' });
      h.type('9');
      h.blur();
      await h.sent[0]!.fail();
      h.leave();
      h.elsewhere('12');
      await h.online();
      expect(h.sent).toHaveLength(1);
      h.show({ stored: '12' });
      h.back();
      expect(h.f().text).toBe('9');
      expect(h.f().error).toContain('changed somewhere else');
    });

    it('untouched or saved, nothing is kept', async () => {
      const h = field({ stored: '5' });
      h.type('9');
      h.blur();
      await h.sent[0]!.ok();
      h.leave();
      h.show({ stored: '3' });
      h.back();
      expect(h.f().text).toBe('3');
    });

    it('a save that landed with its answer lost is settled by the re-read', async () => {
      const h = field({ stored: '5' });
      h.type('9');
      h.blur();
      await h.sent[0]!.fail();
      h.leave();
      h.elsewhere('9'); // it had landed
      await h.online();
      expect(h.sent).toHaveLength(1);
      h.show({ stored: '4' }); // changed on another device since
      h.back();
      expect(h.f()).toMatchObject({ text: '4', error: null });
    });

    describe('the page closed on newer text', () => {
      const failed = async () => {
        const h = field({ stored: '5' });
        h.type('9');
        h.blur();
        await h.sent[0]!.fail();
        return h;
      };
      const reopen = (h: ReturnType<typeof field>) => {
        h.leave();
        h.back();
        return h.f();
      };

      it('text never sent goes: typed with no blur (the browser’s Back), or not parsed', async () => {
        const h = field({ stored: '5' });
        h.type('7');
        expect(reopen(h)).toMatchObject({ text: '5', error: null });
        h.type('bad');
        h.blur();
        expect(reopen(h)).toMatchObject({ text: '5', error: null });
        h.blur();
        await h.online();
        expect(h.sent).toEqual([]);
      });

      it.each(['7', 'bad'])('over a failed save, “%s” goes and that save stays', async (newer) => {
        const h = await failed();
        h.type(newer);
        if (newer === 'bad') h.blur();
        expect(reopen(h)).toMatchObject({ text: '9', canRetry: true });
        h.enter();
        expect(texts(h)).toEqual(['9', '9']);
      });

      it('typed back to the stored value and not left, the save on its way still counts', async () => {
        const h = field({ stored: '5' });
        h.type('9');
        h.blur();
        h.type('5');
        h.leave();
        await h.sent[0]!.fail();
        h.back();
        expect(h.f()).toMatchObject({ text: '9', canRetry: true });
      });
    });

    it('a row deleted elsewhere: the re-read finds none, and its save is given up', async () => {
      const h = field({ stored: '5' });
      h.type('9');
      h.blur();
      await h.sent[0]!.fail();
      h.leave();
      h.reread.mockResolvedValueOnce(null);
      await h.online();
      expect(hasKeptText()).toBe(false);
    });

    it('a row deleted while its save and a newer one are out: neither is kept, the waiting one never goes', async () => {
      const h = field({ stored: '5' });
      h.type('9');
      h.blur();
      h.type('12');
      h.blur();
      h.leave();
      giveUpKept((id) => id === 'other');
      expect(hasKeptText()).toBe(true);
      giveUpKept((id) => id === 'test');
      expect(hasKeptText()).toBe(false);
      await h.sent[0]!.fail();
      expect(texts(h)).toEqual(['9']);
      expect(hasKeptText()).toBe(false);
    });

    it('hasKeptText is true only while a closed page’s tried save isn’t stored', async () => {
      const h = field({ stored: '5' });
      h.type('9');
      h.blur();
      await h.sent[0]!.fail();
      expect(hasKeptText()).toBe(false); // still on screen
      h.leave();
      expect(hasKeptText()).toBe(true);
      await h.online();
      await h.sent[1]!.ok();
      expect(hasKeptText()).toBe(false);
      h.back();
      h.type('12');
      h.leave(); // never sent
      expect(hasKeptText()).toBe(false);
    });
  });

  it('back online while newer text is typed: the failed save goes, the typed text stays unsent', async () => {
    const h = field({ stored: '5' });
    h.type('9');
    h.blur();
    await h.sent[0]!.fail();
    h.type('12');
    await h.online();
    expect(texts(h)).toEqual(['9', '9']);
    expect(h.f().text).toBe('12');
    await h.sent[1]!.ok();
    h.show({ stored: '9' });
    expect(h.f()).toMatchObject({ text: '12', error: null });
    h.blur();
    expect(texts(h)).toEqual(['9', '9', '12']);
  });

  it('two reconnects in a row resend once', async () => {
    const h = field({ stored: '5' });
    h.type('9');
    h.blur();
    await h.sent[0]!.fail();
    const answers: ((stored: string) => void)[] = [];
    h.reread.mockImplementation(() => new Promise((r) => answers.push(r)));
    await h.online();
    await h.online();
    await act(async () => answers[0]!('5'));
    await h.sent[1]!.ok();
    await act(async () => answers[1]!('5')); // read before the resend landed
    expect(h.sent).toHaveLength(2);
  });

  it('typed back to the stored value over a failed save, it is sent: that save may have landed', async () => {
    const h = field({ stored: '5' });
    h.type('9');
    h.blur();
    await h.sent[0]!.fail(); // a 504: the server may hold 9
    h.type('5');
    h.blur();
    expect(texts(h)).toEqual(['9', '5']);
    await h.sent[1]!.ok();
    expect(h.f()).toMatchObject({ text: '5', error: null });
  });

  it('typed back over a failed save, and that fails too: it says so, and the next fresh read settles it', async () => {
    const h = field({ stored: '5' });
    h.type('9');
    h.blur();
    await h.sent[0]!.fail(); // it landed; only its answer was lost
    h.elsewhere('9');
    h.type('5');
    h.blur();
    await h.sent[1]!.fail();
    expect(h.f()).toMatchObject({ text: '5', canRetry: true });
    await h.online();
    h.show({ stored: '9' });
    expect(h.f().error).toContain('changed somewhere else');
    h.enter();
    expect(texts(h)).toEqual(['9', '5', '5']);
  });

  it('typed back while offline, nothing is sent: that save never left', async () => {
    const net = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const h = field({ stored: '5' });
    h.type('9');
    h.blur();
    await h.sent[0]!.fail();
    h.type('5');
    h.blur();
    expect(h.f()).toMatchObject({ text: '5', error: null });
    net.mockReturnValue(true);
    await h.online();
    expect(texts(h)).toEqual(['9']);
  });

  it('leaving a failed field with nothing typed since reads fresh first, and never saves over a newer value', async () => {
    const h = field({ stored: '5' });
    h.type('9');
    h.enter(); // the focus stays in the field
    await h.sent[0]!.fail();
    h.elsewhere('12');
    await h.blurAgain();
    expect(texts(h)).toEqual(['9']);
    h.show({ stored: '12' });
    expect(h.f()).toMatchObject({ text: '9', canRetry: true });
    expect(h.f().error).toContain('changed somewhere else');
  });

  it('text typed today over yesterday’s failed save is today’s, and leaving the field saves it', async () => {
    const h = field({ stored: '', scope: 'mon' });
    h.type('monday plan');
    h.blur();
    await h.sent[0]!.fail();
    h.show({ stored: '', scope: 'tue' });
    h.type('tuesday plan');
    h.blur();
    expect(h.sent.map((s) => [s.text, s.scope])).toEqual([
      ['monday plan', 'mon'],
      ['tuesday plan', 'tue'],
    ]);
  });

  it('held at the rollover, text typed on is today’s, and an old reason it didn’t parse goes', () => {
    const h = field({ stored: '', scope: 'mon' });
    h.type('bad');
    h.enter();
    h.show({ stored: '', scope: 'tue' });
    h.type('5');
    h.blur();
    expect(h.f()).toMatchObject({ text: '5', canRetry: true });
    expect(h.f().error).toContain('new day');
    h.type('6');
    h.blur();
    expect(h.sent.map((s) => [s.text, s.scope])).toEqual([['6', 'tue']]);
  });
});
