import { useRef, useState } from 'react';
import { fmtMonthShortDay, ulid } from '@aperture/shared';
import { ACTIVITY_KINDS } from '@aperture/shared';
import type {
  Activity,
  ActivityInput,
  ActivityIntensity,
  ActivityKind,
  ActivityPatch,
  MovementWeek,
} from '@aperture/shared';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { Text } from '../../components/Text';
import { dotLine } from '../../lib/format';
import { fmtCal } from './fmt';

const KIND_LABEL: Record<ActivityKind, string> = {
  walk: 'Walk',
  light_gym: 'Light gym',
  sport: 'Sport',
  other: 'Other',
};
const WEEKS = 9; // this week and the last 8

const weekMinutes = (w: MovementWeek) =>
  w.fluxMinutes + ACTIVITY_KINDS.reduce((n, k) => n + w.activityMinutes[k], 0);

function weekText(w: MovementWeek): string {
  const parts = [`${fmtCal(weekMinutes(w))} min`];
  if (w.fluxDays) parts.push(`${w.fluxDays} Flux ${w.fluxDays === 1 ? 'day' : 'days'}`);
  if (w.avgSteps !== null) parts.push(`${fmtCal(w.avgSteps)} steps a day`);
  return dotLine(parts);
}

interface Draft {
  kind: ActivityKind;
  minutes: string;
  intensity: ActivityIntensity | null;
}
const BLANK: Draft = { kind: 'walk', minutes: '', intensity: null };

// The movement card: this week and the last 8 as rows with thin bars (Flux minutes plus the rest); today's
// activities with Edit and Delete; and the add form, under the profile's activity note.
export function MovementCard({
  today,
  weeks,
  activities,
  activityNote,
  pending = false,
  onLog,
  onUpdate,
  onDelete,
}: {
  today: string;
  weeks: readonly MovementWeek[];
  activities: readonly Activity[]; // today's, live
  pending?: boolean; // today's read hasn't landed: never "nothing logged" over an unknown list
  activityNote: string;
  onLog: (input: ActivityInput) => Promise<unknown>;
  onUpdate: (day: string, id: string, patch: ActivityPatch) => Promise<unknown>;
  onDelete: (day: string, id: string) => Promise<unknown>;
}) {
  const shown = weeks.slice(-WEEKS).reverse();
  const most = Math.max(1, ...shown.map(weekMinutes));
  const [draft, setDraftState] = useState<Draft>(BLANK);
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLElement>(null);
  const kindRef = useRef<HTMLSelectElement>(null);
  // One id per add, kept across a retry of the same draft so a resent write is put-if-absent, never a second
  // row. Any change to the draft drops it: a write that landed with a lost answer would otherwise swallow
  // the changed values as "already there".
  const pendingId = useRef<string | null>(null);
  const setDraft = (d: Draft) => {
    pendingId.current = null;
    setDraftState(d);
  };

  const run = async (write: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await write();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t save. Try again.');
      return false;
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    const minutes = Number(draft.minutes.trim());
    if (!Number.isInteger(minutes) || minutes < 1)
      return setError('Minutes must be a whole number, 1 or more.');
    const fields = { kind: draft.kind, minutes, intensity: draft.intensity };
    if (editing) {
      if (await run(() => onUpdate(today, editing, fields))) {
        setEditing(null);
        setDraft(BLANK);
        list.current?.focus();
      }
      return;
    }
    pendingId.current ??= ulid();
    const id = pendingId.current;
    if (await run(() => onLog({ id, day: today, ...fields }))) {
      pendingId.current = null;
      setDraft(BLANK);
      list.current?.focus(); // the new row is in the list; an emptied form disables Add
    }
  };
  const remove = async (id: string) => {
    if (await run(() => onDelete(today, id))) {
      if (editing === id) {
        setEditing(null);
        setDraft(BLANK);
      }
      list.current?.focus(); // the row is gone: focus goes back to the list, never to the page
    }
  };
  const edit = (a: Activity) => {
    setEditing(a.id);
    setError(null);
    setDraft({ kind: a.kind, minutes: String(a.minutes), intensity: a.intensity });
    kindRef.current?.focus();
  };
  const cancel = () => {
    setEditing(null);
    setDraft(BLANK);
    kindRef.current?.focus(); // the Cancel button goes away: focus stays in the form
  };

  return (
    <Card className="flex flex-col gap-3">
      <Text as="h2" size="lg" weight="semibold">
        Movement
      </Text>
      <ul aria-label="Weeks" className="flex flex-col gap-1.5">
        {shown.map((w, i) => (
          <li key={w.weekStart} className="flex flex-col gap-0.5">
            <div className="flex justify-between gap-2">
              <Text
                size="sm"
                tone={i === 0 ? 'ink' : 'muted'}
                className="shrink-0 whitespace-nowrap"
              >
                {i === 0 ? 'This week' : `Week of ${fmtMonthShortDay(w.weekStart)}`}
              </Text>
              <Text size="sm" tone="muted" tabular className="text-right">
                {weekText(w)}
              </Text>
            </div>
            <div className="h-1.5 rounded-full bg-panel-2" aria-hidden>
              <div
                className="h-full rounded-full bg-teal"
                style={{ width: `${(weekMinutes(w) / most) * 100}%` }}
              />
            </div>
          </li>
        ))}
      </ul>
      <div className="flex flex-col gap-1">
        <Text as="h3" size="sm" tone="muted" ref={list} tabIndex={-1}>
          Today
        </Text>
        {pending ? (
          <Text size="sm" tone="muted">
            Loading…
          </Text>
        ) : activities.length === 0 ? (
          <Text size="sm" tone="muted">
            Nothing logged today. Flux sets count on their own.
          </Text>
        ) : (
          <ul className="flex flex-col">
            {activities.map((a) => {
              const name = `${KIND_LABEL[a.kind]}, ${a.minutes} min`;
              return (
                <li key={a.id} className="flex items-center justify-between gap-2">
                  <Text size="sm" tabular>
                    {name}
                    {a.intensity ? ` · ${a.intensity}` : ''}
                  </Text>
                  <span className="flex gap-1">
                    <Button
                      variant="quiet"
                      size="sm"
                      className="min-h-11"
                      aria-label={`Edit ${name}`}
                      onClick={() => edit(a)}
                    >
                      Edit
                    </Button>
                    <Button
                      variant="quiet"
                      size="sm"
                      className="min-h-11"
                      aria-label={`Delete ${name}`}
                      disabled={busy}
                      onClick={() => void remove(a.id)}
                    >
                      Delete
                    </Button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <form
        aria-label={editing ? 'Edit activity' : 'Add activity'}
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {activityNote.trim() && (
          <Text size="sm" tone="muted">
            From your profile: {activityNote.trim()}
          </Text>
        )}
        <div className="grid grid-cols-2 gap-2">
          <Select
            ref={kindRef}
            label="Kind"
            value={draft.kind}
            options={ACTIVITY_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
            onChange={(e) => setDraft({ ...draft, kind: e.target.value as ActivityKind })}
          />
          <Field
            label="Minutes"
            inputMode="numeric"
            autoComplete="off"
            value={draft.minutes}
            onChange={(e) => setDraft({ ...draft, minutes: e.target.value })}
          />
        </div>
        <div role="group" aria-label="Intensity" className="flex gap-1">
          {(['easy', 'moderate'] as const).map((v) => (
            <Button
              key={v}
              type="button"
              size="sm"
              variant={draft.intensity === v ? 'primary' : 'ghost'}
              className="min-h-11"
              aria-pressed={draft.intensity === v}
              onClick={() => setDraft({ ...draft, intensity: draft.intensity === v ? null : v })}
            >
              {v === 'easy' ? 'Easy' : 'Moderate'}
            </Button>
          ))}
        </div>
        <div className="flex gap-2">
          <Button type="submit" className="min-h-11" disabled={busy || !draft.minutes.trim()}>
            {editing ? 'Save changes' : 'Add'}
          </Button>
          {editing && (
            <Button type="button" variant="quiet" className="min-h-11" onClick={cancel}>
              Cancel
            </Button>
          )}
        </div>
        {error && (
          <div role="alert">
            <Text size="sm" tone="danger">
              {error}
            </Text>
          </div>
        )}
      </form>
    </Card>
  );
}
