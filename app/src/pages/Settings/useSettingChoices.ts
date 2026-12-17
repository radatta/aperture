import { useRef, useState } from 'react';
import {
  FUEL_TIME_KEY,
  fuelTimesOf,
  nudgeSettingsError,
  nudgeSettingsOf,
  REMINDER_SETTINGS_DEFAULTS,
} from '@aperture/shared';
import type {
  FuelNudgeKind,
  FuelTimeKey,
  NudgeSettingKey,
  NudgeSettings,
  ReminderSettingKey,
  Settings,
} from '@aperture/shared';
import { useSettings, useUpdateSettings } from '../../data/hooks/useSettings';

type Choices = Pick<Settings, ReminderSettingKey | FuelTimeKey> & NudgeSettings;
type ChoiceKey = keyof Choices;

// The cards of Settings › Notifications save through one scope, so their saves go in the order they were tapped.
const SAVE_SCOPE = 'notifications';
const TOGGLE_KEYS = Object.keys(REMINDER_SETTINGS_DEFAULTS) as ReminderSettingKey[];
const HOUR_KEYS: readonly ChoiceKey[] = ['nudgeStartHour', 'nudgeEndHour'];
const isToggle = (k: ChoiceKey) => (TOGGLE_KEYS as ChoiceKey[]).includes(k);

const fuelTimeChoices = (s: Settings) => {
  const times = fuelTimesOf(s);
  return Object.fromEntries(
    (Object.keys(times) as FuelNudgeKind[]).map((k) => [FUEL_TIME_KEY[k], times[k]]),
  ) as Pick<Settings, FuelTimeKey>;
};

// A row from before the toggles reads undefined: on (reminderEnabled).
const choicesOf = (s: Settings) =>
  ({
    ...Object.fromEntries(TOGGLE_KEYS.map((k) => [k, s[k] !== false])),
    ...nudgeSettingsOf(s),
    ...fuelTimeChoices(s),
  }) as Choices;
const without = <T extends object>(o: T, keys: readonly (keyof T)[]): T => {
  const out = { ...o };
  for (const k of keys) delete out[k];
  return out;
};
const errText = (e: unknown) =>
  e instanceof Error ? e.message : 'Something went wrong — try again.';

// Each setting as chosen here, over the saved one, and why a choice didn't save — by key, since a mutation only
// speaks for its newest save. Nothing is disabled while a save is on its way: that would drop the focus. A choice
// that didn't save stays on screen in a select; a toggle goes back, so one more tap tries again.
export function useSettingChoices(settings: Settings) {
  const update = useUpdateSettings(SAVE_SCOPE);
  // Read here too: the render that drops a saved choice then already has the value it saved as.
  const saved = choicesOf(useSettings().data ?? settings);
  const [{ picked, refused }, setState] = useState<{
    picked: Partial<Choices>;
    refused: Partial<Record<ChoiceKey, { value: unknown; why: string }>>;
  }>({ picked: {}, refused: {} });
  // Each key's newest save still on its way; an older one's answer no longer matters.
  const sent = useRef(new Map<ChoiceKey, Partial<Choices>>());
  // A refused choice the saved value has since reached (its answer was lost, or another device chose the same) is
  // settled: drop it, or it would hide the next change made elsewhere.
  const landed = (Object.keys(refused) as ChoiceKey[]).filter(
    (k) => refused[k]?.value === saved[k],
  );
  if (landed.length)
    setState((s) => ({ picked: without(s.picked, landed), refused: without(s.refused, landed) }));
  const shown: Choices = { ...saved, ...picked };

  function choose<K extends ChoiceKey>(key: K, value: Choices[K]) {
    // Back on the saved value with no save on its way: nothing of this key's left to send.
    const back = value === saved[key] && !sent.current.has(key);
    const next: Partial<Choices> = back ? without(picked, [key]) : { ...picked, [key]: value };
    const isHour = HOUR_KEYS.includes(key);
    const invalid = isHour ? nudgeSettingsError({ ...saved, ...next }) : null;
    setState((s) => {
      const cleared = without(s.refused, [key]);
      return {
        picked: back ? without(s.picked, [key]) : { ...s.picked, [key]: value },
        refused: invalid && !back ? { ...cleared, [key]: { value, why: invalid } } : cleared,
      };
    });
    if (invalid) return;
    // The hours are checked as a pair, so the other one goes along unless this very choice of it is on its way.
    const keys = (isHour ? HOUR_KEYS : [key]).filter(
      (k) => next[k] !== undefined && (k === key || sent.current.get(k)?.[k] !== next[k]),
    );
    if (keys.length) save(keys, Object.fromEntries(keys.map((k) => [k, next[k]])));
  }

  function save(keys: readonly ChoiceKey[], patch: Partial<Choices>) {
    for (const k of keys) sent.current.set(k, patch);
    setState((s) => ({ ...s, refused: without(s.refused, keys) }));
    // Only what is still this save's: no newer save of the key, and no newer choice waiting (hours not yet valid).
    const settle = (why?: string) => {
      const own = keys.filter((k) => sent.current.get(k) === patch);
      for (const k of own) sent.current.delete(k);
      setState((s) => {
        const mine = own.filter((k) => s.picked[k] === patch[k]);
        if (why === undefined) return { ...s, picked: without(s.picked, mine) };
        return {
          picked: without(s.picked, mine.filter(isToggle)),
          refused: {
            ...s.refused,
            ...Object.fromEntries(mine.map((k) => [k, { value: patch[k], why }])),
          },
        };
      });
    };
    update.mutateAsync(patch).then(
      () => settle(),
      (e: unknown) => settle(errText(e)),
    );
  }

  const refusal = (key: ChoiceKey) => refused[key]?.why ?? null;
  const invalid = nudgeSettingsError(shown);
  const pickError = (why: string | null) => (why ? `Couldn’t save that: ${why}` : null);
  return {
    saved,
    shown,
    choose,
    toggleError: (key: ReminderSettingKey) => refusal(key) && 'Couldn’t save that — try again.',
    paceError: (key: NudgeSettingKey | FuelTimeKey) => pickError(refusal(key)),
    hoursError: invalid
      ? `${invalid} — not saved.`
      : pickError(refusal('nudgeStartHour') ?? refusal('nudgeEndHour')),
  };
}
export type SettingChoices = ReturnType<typeof useSettingChoices>;
