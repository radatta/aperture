import { useId, useRef, useState } from 'react';
import {
  DAY_REMINDER_TIME,
  FUEL_LOG_SINCE,
  FUEL_NUDGE_TIMES,
  FUEL_PROTEIN_SHORT_G,
  HABIT_DAILY_CAP,
  NUDGE_HOLD_MAX_MIN,
  NUDGE_RANGES,
  NUDGE_SETTING_KEYS,
  nudgeSettingsOf,
  RITUAL_TIMES,
  fmtClock12,
  fmtHour12,
  inNudgeWindow,
  nudgeSettingsError,
  nudgeWindow,
  PUSH_NO_DEVICE_ERROR,
  PUSH_UNCONFIGURED_ERROR,
  todayKey,
  userDueEpoch,
} from '@aperture/shared';
import type {
  NudgeSettingKey,
  NudgeSettings,
  PushDevice,
  PushStatus,
  ReminderSettingKey,
  Settings,
} from '@aperture/shared';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { LoadError } from '../../components/LoadError';
import { Select } from '../../components/Select';
import { Text } from '../../components/Text';
import { useNow } from '../../lib/useNow';
import { useSettings, useUpdateSettings } from '../../data/hooks/useSettings';
import {
  usePushStamp,
  usePushStatus,
  useSendTestPush,
  useSubscribePush,
  useUnsubscribePush,
} from '../../data/hooks/usePush';
import {
  deniedCopy,
  deviceIdHere,
  dismissRemovedElsewhere,
  notificationPermission,
  PUSH_INSTALL_COPY,
  PUSH_UNSUPPORTED_COPY,
  pushSupport,
  removedElsewhereHere,
  subscribeHere,
  syncErrorHere,
} from '../../modules/push/browserPush';
import { deviceLines, pollerLines, testPending } from '../../modules/push/health';
import type { HealthLine } from '../../modules/push/health';
import { SectionFlag, SettingsSection } from './SettingsSection';

// "Removed from another device", worded for what this browser can do next — never pointing at an Enable
// button the state doesn't show.
export const REMOVED_ELSEWHERE_COPY =
  'Removed from another device — tap Enable to turn reminders back on here.';
export const REMOVED_ELSEWHERE_DENIED_COPY =
  'Removed from another device — allow notifications for Aperture, then tap Enable to turn reminders back on here.';
export const REMOVED_ELSEWHERE_INSTALL_COPY =
  'Removed from another device — open Aperture from your Home Screen to turn reminders back on here.';
export const REMOVED_ELSEWHERE_UNSUPPORTED_COPY =
  'Removed from another device — reminders can’t be turned back on in this browser.';

const errText = (e: unknown) =>
  e instanceof Error ? e.message : 'Something went wrong — try again.';

const AT = fmtClock12(DAY_REMINDER_TIME);
interface Kind {
  key: ReminderSettingKey;
  label: string;
  hint: string;
}
const REMINDERS: Kind[] = [
  { key: 'remindTimed', label: 'Timed deadlines', hint: 'At the due time.' },
  { key: 'remindDueDay', label: `Day-only deadlines at ${AT}`, hint: 'On the due day.' },
  {
    key: 'remindPlanned',
    label: `Planned tasks at ${AT}`,
    hint: 'On the day you planned them for.',
  },
];
// The two rituals keep their own times, whatever the nudge hours.
const RITUALS: Kind[] = [
  {
    key: 'nudgeMorning',
    label: `Plan your day at ${fmtClock12(RITUAL_TIMES.ritualMorning)}`,
    hint: 'How many tasks are planned for today.',
  },
  {
    key: 'nudgeNight',
    label: `Close the day at ${fmtClock12(RITUAL_TIMES.ritualNight)}`,
    hint: 'How many of today’s planned tasks are done and still open.',
  },
];
const FUEL: (Kind & { time: string })[] = [
  {
    key: 'nudgeFuelLog',
    time: FUEL_NUDGE_TIMES.fuelLog,
    label: `Log food at ${fmtClock12(FUEL_NUDGE_TIMES.fuelLog)}`,
    hint: `When nothing is logged since ${fmtClock12(FUEL_LOG_SINCE)}.`,
  },
  {
    key: 'nudgeFuelProtein',
    time: FUEL_NUDGE_TIMES.fuelProtein,
    label: `Protein at ${fmtClock12(FUEL_NUDGE_TIMES.fuelProtein)}`,
    hint: `When protein is ${FUEL_PROTEIN_SHORT_G} g or more short of target.`,
  },
];
const LOG: Kind = {
  key: 'nudgeJournal',
  label: 'Log after a quiet stretch',
  hint: 'Once nothing has been logged for the gap below.',
};
const FLUX: Kind = {
  key: 'nudgeFlux',
  label: 'Flux toward a daily target',
  hint: 'Spread across nudge hours, until today’s sessions reach the target.',
};

// The nudges' hours and pace (reminders.md → §2b). Whole-number choices, so the only refusal left on this side is
// hours that don't start before they end.
const hourLabel = (h: number) => (h === 24 ? 'midnight' : fmtHour12(h));
const range = (key: NudgeSettingKey, label: (n: number) => string) => {
  const [min, max] = NUDGE_RANGES[key];
  return Array.from({ length: max - min + 1 }, (_, i) => ({
    value: String(min + i),
    label: label(min + i),
  }));
};
const PICKS: Record<
  NudgeSettingKey,
  { label: string; options: { value: string; label: string }[] }
> = {
  nudgeStartHour: { label: 'Nudge hours from', options: range('nudgeStartHour', hourLabel) },
  nudgeEndHour: { label: 'until', options: range('nudgeEndHour', hourLabel) },
  nudgeJournalGapHours: {
    label: 'Log gap',
    options: range('nudgeJournalGapHours', (n) => `${n} h`),
  },
  nudgeFluxTarget: {
    label: 'Flux sessions a day',
    options: range('nudgeFluxTarget', String),
  },
};
const HOUR_KEYS: readonly NudgeSettingKey[] = ['nudgeStartHour', 'nudgeEndHour'];

// Both cards save through one scope, so their saves go in the order they were tapped.
const SAVE_SCOPE = 'notifications';

// Settings › Notifications (docs/areas/tasks/reminders.md): which reminders ping, which devices get them,
// and whether it's all working — the poller's heartbeat, its last send or error, each device's (D6).
// Send test proves the whole chain: it queues a ping the poller sends on its next tick.
// Home's "couldn't refresh" line links to /settings#notifications, which opens this section.
export function NotificationsSection() {
  const { data: settings } = useSettings();
  return (
    <SettingsSection id="notifications" title="Notifications">
      {settings && <RemindersCard settings={settings} />}
      {settings && <NudgesCard settings={settings} />}
      <DevicesCard />
    </SettingsSection>
  );
}

function RemindersCard({ settings }: { settings: Settings }) {
  const update = useUpdateSettings(SAVE_SCOPE);
  return (
    <Card className="flex flex-col gap-3">
      <Text size="sm" tone="muted">
        Remind me about:
      </Text>
      {REMINDERS.map((k) => (
        <KindToggle key={k.key} kind={k} settings={settings} update={update} />
      ))}
      <ToggleNotSaved update={update} />
    </Card>
  );
}

type Update = ReturnType<typeof useUpdateSettings>;

function KindToggle({
  kind: k,
  settings,
  update,
  note,
}: {
  kind: Kind;
  settings: Settings;
  update: Update;
  note?: string | null;
}) {
  const id = useId();
  return (
    // The hint sits outside the <label>, so each toggle's name is just its kind.
    <div className="flex flex-col">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          // A row from before the toggles reads undefined: on (reminderEnabled).
          checked={settings[k.key] !== false}
          disabled={update.isPending}
          aria-describedby={id}
          onChange={(e) => update.mutate({ [k.key]: e.target.checked })}
        />
        <Text size="sm">{k.label}</Text>
      </label>
      <div id={id} className="flex flex-col pl-6">
        <Text size="xs" tone="muted">
          {k.hint}
        </Text>
        {note && (
          <Text size="xs" tone="muted">
            {note}
          </Text>
        )}
      </div>
    </div>
  );
}

const ToggleNotSaved = ({ update }: { update: Update }) =>
  update.isError && (
    <div role="alert">
      <SectionFlag tone="danger" label="Not saved" />
      <Text size="xs" tone="danger">
        Couldn&apos;t save that — try again.
      </Text>
    </div>
  );

// The hours and pace as chosen here but not (yet) saved. A choice stays on screen until it's saved or changed, and
// each key keeps its own refusal: the mutation's `isError` only speaks for its newest save.
function useNudgePicks(saved: NudgeSettings) {
  const update = useUpdateSettings(SAVE_SCOPE);
  const [picked, setPicked] = useState<Partial<NudgeSettings>>({});
  const [refused, setRefused] = useState<Partial<Record<NudgeSettingKey, string>>>({});
  // Each key's newest save still on its way; an older one's answer no longer matters.
  const saving = useRef(new Map<NudgeSettingKey, symbol>());
  const shown: NudgeSettings = { ...saved, ...picked };

  function choose(key: NudgeSettingKey, value: number) {
    // Back on the saved value with no save on its way: nothing of this key's left to send.
    const back = value === saved[key] && !saving.current.has(key);
    const pickIn = (p: Partial<NudgeSettings>) =>
      back ? without(p, [key]) : { ...p, [key]: value };
    const next = pickIn(picked);
    setPicked(pickIn);
    setRefused((r) => without(r, [key]));
    const isHour = HOUR_KEYS.includes(key);
    const invalid = isHour && nudgeSettingsError({ ...saved, ...next });
    if (invalid) {
      if (!back) setRefused((r) => ({ ...r, [key]: invalid }));
      return;
    }
    // The hours are checked as a pair, so the other one goes along if it's still unsaved.
    const keys = (isHour ? HOUR_KEYS : [key]).filter(
      (k) => next[k] !== undefined && (k === key || !saving.current.has(k)),
    );
    if (keys.length) save(keys, Object.fromEntries(keys.map((k) => [k, next[k]])));
  }

  function save(keys: NudgeSettingKey[], patch: Partial<NudgeSettings>) {
    const mine = Symbol();
    for (const k of keys) saving.current.set(k, mine);
    setRefused((r) => without(r, keys));
    const settle = () => {
      const own = keys.filter((k) => saving.current.get(k) === mine);
      for (const k of own) saving.current.delete(k);
      return own;
    };
    update.mutateAsync(patch).then(
      () => {
        const own = settle();
        setPicked((p) => without(p, own));
      },
      (e: unknown) => {
        const own = settle();
        setRefused((r) => ({ ...r, ...Object.fromEntries(own.map((k) => [k, errText(e)])) }));
      },
    );
  }

  const invalid = nudgeSettingsError(shown);
  const why = NUDGE_SETTING_KEYS.map((k) => refused[k]).find((m) => m !== undefined);
  const error = invalid ? `${invalid} — not saved.` : why ? `Couldn’t save that: ${why}` : null;
  return { shown, choose, error };
}
const without = <T extends object>(o: T, keys: readonly (keyof T)[]): T => {
  const out = { ...o };
  for (const k of keys) delete out[k];
  return out;
};

// When the hours start before the day does, when nudges really begin (nudgeWindow's floor).
function dayStartNote({ nudgeStartHour, nudgeEndHour }: NudgeSettings, dayStartHour: number) {
  if (nudgeStartHour >= dayStartHour) return null;
  const at = `Your day starts at ${fmtHour12(dayStartHour)}`;
  return nudgeEndHour > dayStartHour
    ? `${at}, so they begin then.`
    : `${at}, after these hours end, so none of the four will go.`;
}

function NudgesCard({ settings }: { settings: Settings }) {
  const update = useUpdateSettings(SAVE_SCOPE);
  // Read here too: the render that drops a saved choice then already has the value it saved as.
  const now = useSettings().data ?? settings;
  const saved = nudgeSettingsOf(now);
  const { shown, choose, error } = useNudgePicks(saved);
  const today = todayKey(now.dayStartHour);
  const hours = nudgeWindow(today, saved, userDueEpoch, now.dayStartHour);
  const startNote = dayStartNote(saved, now.dayStartHour);
  const toggle = (kind: Kind, note?: string | null) => (
    <KindToggle key={kind.key} kind={kind} settings={now} update={update} note={note} />
  );
  const pick = (key: NudgeSettingKey) => (
    <Select
      label={PICKS[key].label}
      value={String(shown[key])}
      options={PICKS[key].options}
      onChange={(e) => choose(key, Number(e.target.value))}
      className="w-32"
    />
  );
  return (
    <Card className="flex flex-col gap-3">
      <Text size="sm" tone="muted">
        Nudges:
      </Text>
      {RITUALS.map((k) => toggle(k))}
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap gap-3">
          {pick('nudgeStartHour')}
          {pick('nudgeEndHour')}
        </div>
        <Text size="xs" tone="muted">
          The four below keep to these hours. The two above keep their own times.
        </Text>
        {startNote && (
          <Text size="xs" tone="muted">
            {startNote}
          </Text>
        )}
      </div>
      {FUEL.map((k) =>
        toggle(
          k,
          inNudgeWindow(userDueEpoch(today, k.time), hours)
            ? null
            : 'Outside your nudge hours, so it won’t go.',
        ),
      )}
      {toggle(LOG)}
      <div className="pl-6">{pick('nudgeJournalGapHours')}</div>
      {toggle(FLUX)}
      <div className="pl-6">{pick('nudgeFluxTarget')}</div>
      <Text size="xs" tone="muted">
        {`Log and Flux: never more than ${HABIT_DAILY_CAP} of each a day. One due during a calendar event waits for it to end, up to ${NUDGE_HOLD_MAX_MIN} min.`}
      </Text>
      <ToggleNotSaved update={update} />
      {error && (
        <div role="alert">
          <SectionFlag tone="danger" label="Not saved" />
          <Text size="xs" tone="danger" className="break-words">
            {error}
          </Text>
        </div>
      )}
    </Card>
  );
}

const Lines = ({ lines }: { lines: HealthLine[] }) =>
  lines.map((l) => (
    <Text key={l.text} as="p" size="xs" tone={l.tone} className="break-words">
      {l.tone === 'danger' && <SectionFlag tone="danger" label="Check reminders" />}
      {l.text}
    </Text>
  ));

function DevicesCard() {
  const statusQ = usePushStatus({ poll: true });
  const now = useNow();
  const s = statusQ.data;
  return (
    <Card className="flex flex-col gap-3">
      <Text weight="medium">Devices</Text>
      {/* A refresh that fails after a good read: said here, so a page that can't read isn't taken for a
          poller that stopped. */}
      {statusQ.isError && s && (
        <>
          <SectionFlag tone="danger" label="Didn’t load" />
          <LoadError size="xs" onRetry={() => void statusQ.refetch()}>
            Couldn’t refresh reminder status.
          </LoadError>
        </>
      )}
      {statusQ.isError && !s ? (
        <>
          <SectionFlag tone="danger" label="Didn’t load" />
          <LoadError size="xs" onRetry={() => void statusQ.refetch()}>
            Couldn’t load reminder status.
          </LoadError>
        </>
      ) : !s ? (
        <Text size="sm" tone="muted">
          Loading…
        </Text>
      ) : !s.configured ? (
        <>
          <SectionFlag tone="gold" label="Not set up" />
          <Text size="sm" tone="gold">
            {PUSH_UNCONFIGURED_ERROR}
          </Text>
        </>
      ) : (
        <>
          <div aria-label="Reminder health" role="group">
            <Lines lines={pollerLines(s.poller, now)} />
          </div>
          <ThisDevice status={s} />
          <DeviceList devices={s.devices} now={now} />
          <SendTest hasDevices={s.devices.length > 0} lastSentAt={s.poller.lastSentAt} now={now} />
        </>
      )}
    </Card>
  );
}

// This browser: why it can't take reminders, or the button that asks.
function ThisDevice({ status }: { status: PushStatus }) {
  const subscribe = useSubscribePush();
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const support = pushSupport();
  const permission = notificationPermission();
  // This device's stamps (localStorage), re-read whenever the resync or a status read writes one.
  const hereId = usePushStamp(deviceIdHere);
  const onHere = hereId !== null && status.devices.some((d) => d.id === hereId);
  const syncError = usePushStamp(syncErrorHere);
  // Set when a status read found this device removed on another one (usePushStatus): the removal sticks,
  // and the note says so until Enable or Dismiss.
  const removedElsewhere = usePushStamp(removedElsewhereHere);

  // Run straight from the tap: subscribeHere asks for permission before it awaits anything.
  function enable() {
    if (!status.vapidPublicKey) return;
    dismissRemovedElsewhere();
    setError(null);
    setAsking(true);
    subscribeHere(status.vapidPublicKey)
      .then((input) => subscribe.mutateAsync(input))
      .catch((e: unknown) => setError(errText(e)))
      .finally(() => setAsking(false));
  }

  // Shown whatever this browser can do now — a removal elsewhere is news even where Enable can't run.
  // Dismiss sits under the note, its label pulled onto the note's left edge (the button's own padding).
  const removedNote = removedElsewhere && !onHere && (
    <div role="status" className="flex flex-col items-start">
      <SectionFlag tone="gold" label="Removed elsewhere" />
      <Text size="sm" tone="gold">
        {support === 'install'
          ? REMOVED_ELSEWHERE_INSTALL_COPY
          : support === 'unsupported'
            ? REMOVED_ELSEWHERE_UNSUPPORTED_COPY
            : permission === 'denied'
              ? REMOVED_ELSEWHERE_DENIED_COPY
              : REMOVED_ELSEWHERE_COPY}
      </Text>
      <Button variant="quiet" size="sm" className="-ml-3" onClick={dismissRemovedElsewhere}>
        Dismiss
      </Button>
    </div>
  );
  if (support !== 'ok' || permission === 'denied')
    return (
      <div className="flex flex-col gap-1.5">
        {removedNote}
        <SectionFlag tone="gold" label="Off on this device" />
        <Text as="p" size="sm" tone="gold">
          {support === 'install'
            ? PUSH_INSTALL_COPY
            : support === 'unsupported'
              ? PUSH_UNSUPPORTED_COPY
              : deniedCopy()}
        </Text>
      </div>
    );
  return (
    <div className="flex flex-col gap-1.5">
      {removedNote}
      {onHere ? (
        <Text as="p" size="sm" tone="teal">
          On for this device.
        </Text>
      ) : (
        <div>
          <Button size="sm" disabled={asking} onClick={enable}>
            {asking ? 'Enabling…' : 'Enable on this device'}
          </Button>
        </div>
      )}
      <div role="alert">
        {error && (
          <Text as="p" size="xs" tone="danger" className="break-words">
            <SectionFlag tone="danger" label="Not done" />
            {error}
          </Text>
        )}
        {!error && syncError && (
          <Text as="p" size="xs" tone="danger" className="break-words">
            <SectionFlag tone="danger" label="Sync problem" />
            Couldn’t refresh this device’s subscription on launch: {syncError}
          </Text>
        )}
      </div>
    </div>
  );
}

function DeviceList({ devices, now }: { devices: PushDevice[]; now: number }) {
  const hereId = usePushStamp(deviceIdHere);
  if (devices.length === 0)
    return (
      <Text as="p" size="sm" tone="muted">
        No devices yet — enable reminders on your iPhone from the Home Screen app.
      </Text>
    );
  return (
    <ul className="flex flex-col gap-2">
      {devices.map((d) => (
        <DeviceRow key={d.id} device={d} here={d.id === hereId} now={now} />
      ))}
    </ul>
  );
}

function DeviceRow({ device, here, now }: { device: PushDevice; here: boolean; now: number }) {
  const remove = useUnsubscribePush();
  return (
    <li className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-line px-3 py-2">
      <div className="flex min-w-0 flex-col">
        <Text size="sm">
          {device.label}
          {here ? ' (this device)' : ''}
        </Text>
        <Lines lines={deviceLines(device, now)} />
        {remove.isError && (
          <Text as="p" size="xs" tone="danger" className="break-words">
            <SectionFlag tone="danger" label="Not done" />
            Couldn’t remove it: {errText(remove.error)}
          </Text>
        )}
      </div>
      <Button
        variant="quiet"
        size="sm"
        aria-label={`Remove ${device.label}`}
        disabled={remove.isPending}
        onClick={() => remove.mutate(device.id)}
      >
        Remove
      </Button>
    </li>
  );
}

function SendTest({
  hasDevices,
  lastSentAt,
  now,
}: {
  hasDevices: boolean;
  lastSentAt: number | null;
  now: number;
}) {
  const send = useSendTestPush();
  // When the last queued test was tapped: "Sending…" holds until a send lands after it, or it lapses.
  const [queuedAt, setQueuedAt] = useState<number | null>(null);
  const queue = () => {
    const at = Date.now();
    send.mutate(undefined, { onSuccess: () => setQueuedAt(at) });
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="ghost" size="sm" disabled={!hasDevices || send.isPending} onClick={queue}>
        Send test
      </Button>
      <span role="status">
        {!hasDevices ? (
          <Text size="xs" tone="muted">
            {PUSH_NO_DEVICE_ERROR}.
          </Text>
        ) : send.isError ? (
          <Text size="xs" tone="danger" className="break-words">
            <SectionFlag tone="danger" label="Not done" />
            Couldn’t send a test: {errText(send.error)}
          </Text>
        ) : queuedAt !== null && testPending(queuedAt, lastSentAt, now) ? (
          <Text size="xs" tone="teal">
            Sending within a minute…
          </Text>
        ) : null}
      </span>
    </div>
  );
}
