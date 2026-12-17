import { useId, useState } from 'react';
import {
  DAY_REMINDER_TIME,
  FUEL_CAL_SHORT,
  FUEL_PROTEIN_SHORT_G,
  HABIT_DAILY_CAP,
  NUDGE_HOLD_MAX_MIN,
  NUDGE_RANGES,
  RITUAL_TIMES,
  fmtClock12,
  fmtHour12,
  fuelLogSince,
  inNudgeWindow,
  nudgeWindow,
  PUSH_NO_DEVICE_ERROR,
  PUSH_UNCONFIGURED_ERROR,
  todayKey,
  userClockOf,
  userDueEpoch,
  WEIGH_IN_DUE_DAYS,
} from '@aperture/shared';
import type {
  FuelTimeKey,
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
import { useSettings } from '../../data/hooks/useSettings';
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
import { useSettingChoices } from './useSettingChoices';
import type { SettingChoices } from './useSettingChoices';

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
const FUEL: (Kind & { time: FuelTimeKey })[] = [
  {
    key: 'nudgeFuelWeighIn',
    time: 'nudgeFuelWeighInTime',
    label: 'Weigh in',
    hint: `Every day once ${WEIGH_IN_DUE_DAYS} days have passed without a weigh-in, until the next one.`,
  },
  {
    key: 'nudgeFuelLog',
    time: 'nudgeFuelLogTime',
    label: 'Log food',
    hint: '', // names its look-back, which follows the time (FuelNudge)
  },
  {
    key: 'nudgeFuelProtein',
    time: 'nudgeFuelProteinTime',
    label: 'Food left',
    hint: `When the day is ${FUEL_CAL_SHORT} cal or more under your minimum, or ${FUEL_PROTEIN_SHORT_G} g or more short on protein. Names usual foods that would cover it.`,
  },
];
// Half hours, plus the saved time when something else set it to another minute.
const HALF_HOURS = Array.from(
  { length: 48 },
  (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`,
);
const timeOptions = (time: string) =>
  [...new Set([...HALF_HOURS, time])].sort().map((t) => ({ value: t, label: fmtClock12(t) }));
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
  { label: string; name?: string; options: { value: string; label: string }[] }
> = {
  nudgeStartHour: { label: 'Nudge hours from', options: range('nudgeStartHour', hourLabel) },
  nudgeEndHour: {
    label: 'until',
    name: 'Nudge hours until',
    options: range('nudgeEndHour', hourLabel),
  },
  nudgeJournalGapHours: {
    label: 'Log gap',
    options: range('nudgeJournalGapHours', (n) => `${n} h`),
  },
  nudgeFluxTarget: {
    label: 'Flux sessions a day',
    options: range('nudgeFluxTarget', String),
  },
};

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
  const choices = useSettingChoices(settings);
  return (
    <Card className="flex flex-col gap-3">
      <Text size="sm" tone="muted">
        Remind me about:
      </Text>
      {REMINDERS.map((k) => (
        <KindToggle key={k.key} kind={k} choices={choices} />
      ))}
    </Card>
  );
}

function KindToggle({
  kind: k,
  choices,
  note,
}: {
  kind: Kind;
  choices: SettingChoices;
  note?: string | null;
}) {
  const id = useId();
  return (
    // The hint sits outside the <label>, so each toggle's name is just its kind.
    <div className="flex flex-col">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={choices.shown[k.key]}
          aria-describedby={id}
          onChange={(e) => choices.choose(k.key, e.target.checked)}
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
      <NotSaved error={choices.toggleError(k.key)} className="pl-6" />
    </div>
  );
}

// Under the control it speaks for, so it's on screen where the tap was.
const NotSaved = ({ error, className }: { error: string | null; className?: string }) =>
  error && (
    <div role="alert" className={className}>
      <SectionFlag tone="danger" label="Not saved" />
      <Text size="xs" tone="danger" className="break-words">
        {error}
      </Text>
    </div>
  );

// When the hours start before the day does, when nudges really begin (nudgeWindow's floor).
function dayStartNote({ nudgeStartHour, nudgeEndHour }: NudgeSettings, dayStartHour: number) {
  if (nudgeStartHour >= dayStartHour) return null;
  const at = `Your day starts at ${fmtHour12(dayStartHour)}`;
  return nudgeEndHour > dayStartHour
    ? `${at}, so they begin then.`
    : `${at}, after these hours end, so none of the five will go.`;
}

function NudgesCard({ settings }: { settings: Settings }) {
  const choices = useSettingChoices(settings);
  const { saved, shown, choose } = choices;
  const { dayStartHour } = settings;
  const today = todayKey(dayStartHour);
  const hours = nudgeWindow(today, saved, userDueEpoch, dayStartHour);
  const startNote = dayStartNote(saved, dayStartHour);
  const pick = (key: NudgeSettingKey) => (
    <Select
      label={PICKS[key].label}
      aria-label={PICKS[key].name}
      value={String(shown[key])}
      options={PICKS[key].options}
      onChange={(e) => choose(key, Number(e.target.value))}
      className="w-32"
    />
  );
  const pace = (key: NudgeSettingKey) => (
    <div className="flex flex-col gap-1 pl-6">
      {pick(key)}
      <NotSaved error={choices.paceError(key)} />
    </div>
  );
  return (
    <Card className="flex flex-col gap-3">
      <Text size="sm" tone="muted">
        Nudges:
      </Text>
      {RITUALS.map((k) => (
        <KindToggle key={k.key} kind={k} choices={choices} />
      ))}
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap gap-3">
          {pick('nudgeStartHour')}
          {pick('nudgeEndHour')}
        </div>
        <NotSaved error={choices.hoursError} />
        <Text size="xs" tone="muted">
          The five below keep to these hours. The two above keep their own times.
        </Text>
        {startNote && (
          <Text size="xs" tone="muted">
            {startNote}
          </Text>
        )}
      </div>
      {FUEL.map((k) => (
        <div key={k.key} className="flex flex-col gap-3">
          <KindToggle
            kind={
              k.key === 'nudgeFuelLog'
                ? {
                    ...k,
                    hint: `When nothing is logged since ${fmtClock12(
                      userClockOf(fuelLogSince(today, shown[k.time], dayStartHour, userDueEpoch)),
                    )}.`,
                  }
                : k
            }
            choices={choices}
            note={
              shown[k.key] && !inNudgeWindow(userDueEpoch(today, shown[k.time]), hours)
                ? 'Outside your nudge hours, so it won’t go.'
                : null
            }
          />
          <div className="flex flex-col gap-1 pl-6">
            <Select
              label="Time"
              aria-label={`${k.label} time`}
              value={shown[k.time]}
              options={timeOptions(shown[k.time])}
              onChange={(e) => choose(k.time, e.target.value)}
              className="w-32"
            />
            <NotSaved error={choices.paceError(k.time)} />
          </div>
        </div>
      ))}
      <Text size="xs" tone="muted">
        These three go once a day. A new time starts tomorrow if it, or the old one, has already
        passed today.
      </Text>
      <KindToggle kind={LOG} choices={choices} />
      {pace('nudgeJournalGapHours')}
      <KindToggle kind={FLUX} choices={choices} />
      {pace('nudgeFluxTarget')}
      <Text size="xs" tone="muted">
        {`Log and Flux: never more than ${HABIT_DAILY_CAP} of each a day. One due during a calendar event waits for it to end, up to ${NUDGE_HOLD_MAX_MIN} min.`}
      </Text>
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
            <Lines lines={pollerLines(s.poller, now, statusQ.askedAt ?? now)} />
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
