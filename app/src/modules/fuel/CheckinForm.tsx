import { useEffect, useId, useRef, useState } from 'react';
import {
  BODY_LIMITS,
  CHECKIN_FIELDS,
  NECK_PAIN_MAX,
  SLEEP_CHIPS,
  STOMACH_FEELS,
} from '@aperture/shared';
import type { BodyCheckin, CheckinField, CheckinPatch, StomachFeel } from '@aperture/shared';
import { Button } from '../../components/Button';
import { LoadError } from '../../components/LoadError';
import { Text } from '../../components/Text';
import { Textarea } from '../../components/Textarea';
import { dotLine } from '../../lib/format';
import { useUnsaved } from '../update/typedFields';
import { ScaleRow } from './ScaleRow';
import type { ScaleOption } from './ScaleRow';

const scale = (lo: number, hi: number): ScaleOption<number>[] =>
  Array.from({ length: hi - lo + 1 }, (_, i) => ({ value: lo + i, label: String(lo + i) }));
const ONE_TO_FIVE = scale(1, 5);
const NECK = scale(0, NECK_PAIN_MAX);
const STOMACH_LABEL: Record<StomachFeel, string> = { ok: 'OK', off: 'Off' };
const STOMACH: ScaleOption<StomachFeel>[] = STOMACH_FEELS.map((v) => ({
  value: v,
  label: STOMACH_LABEL[v],
}));
type SleepChoice = number | 'other';
const SLEEP: ScaleOption<SleepChoice>[] = [
  ...SLEEP_CHIPS.map((h) => ({ value: h, label: String(h) })),
  { value: 'other', label: 'Other' },
];
const SLEEP_STEP = 0.5;
const SLEEP_MAX = BODY_LIMITS.sleepMax;

// The five taps that make a check-in complete; mood and the note sit behind "More".
const CORE = ['sleepHours', 'sleepQuality', 'energy', 'neckPain', 'stomach'] as const;
const isComplete = (c: BodyCheckin | null) => !!c && CORE.every((k) => c[k] !== null);

const keysOf = (p: CheckinPatch) => Object.keys(p) as CheckinField[];
const without = (p: CheckinPatch, ks: readonly string[]): CheckinPatch =>
  Object.fromEntries(Object.entries(p).filter(([k]) => !ks.includes(k)));

// The tap queue: each tap is one patch, sent one at a time in tap order, so answers never cross. The form
// renders from its own draft (the taps over the server's row), so a slow answer never flips a value back.
// A failed patch marks its fields unsaved and offers Retry; a later tap on the same field supersedes it.
function usePatchQueue(onPatch: (p: CheckinPatch) => Promise<unknown>) {
  const chain = useRef<Promise<void>>(Promise.resolve());
  const seq = useRef(0);
  const latest = useRef<Partial<Record<CheckinField, number>>>({});
  const [draft, setDraft] = useState<CheckinPatch>({});
  const [failed, setFailed] = useState<CheckinPatch>({});
  const send = (patch: CheckinPatch) => {
    const n = ++seq.current;
    const ks = keysOf(patch);
    for (const k of ks) latest.current[k] = n;
    setDraft((d) => ({ ...d, ...patch }));
    setFailed((f) => without(f, ks));
    chain.current = chain.current.then(async () => {
      try {
        await onPatch(patch);
      } catch {
        const stale = ks.filter((k) => latest.current[k] !== n);
        setFailed((f) => ({ ...f, ...without(patch, stale) }));
      }
    });
  };
  const retry = () => send(failed);
  return { draft, failed, send, retry };
}

const fmtSleep = (h: number) => `${h} h`;
function summaryOf(c: BodyCheckin): string {
  return dotLine([
    c.sleepHours !== null && `Slept ${fmtSleep(c.sleepHours)}`,
    c.sleepQuality !== null && `quality ${c.sleepQuality}`,
    c.energy !== null && `energy ${c.energy}`,
    c.neckPain !== null && `neck ${c.neckPain}`,
    c.stomach !== null && `stomach ${c.stomach === 'ok' ? 'OK' : 'off'}`,
    c.mood !== null && `mood ${c.mood}`,
  ]);
}

// The night check-in, inside the Fuel card: one tap per answer, each tap one write, nothing written on
// mount. Complete when the card opens, it is one summary line with Edit. `disabled` while the day can't be
// read: a form over an unknown row would overwrite what it can't see.
// `titled`: a card that already heads it "Check-in" (the Body page) keeps the form's own heading for screen
// readers only, so the words don't show twice.
export function CheckinForm({
  checkin,
  onPatch,
  disabled = false,
  titled = false,
}: {
  checkin: BodyCheckin | null;
  onPatch: (p: CheckinPatch) => Promise<unknown>;
  disabled?: boolean;
  titled?: boolean;
}) {
  const { draft, failed, send, retry } = usePatchQueue(onPatch);
  const [collapsed, setCollapsed] = useState(() => isComplete(checkin));
  const [more, setMore] = useState(false);
  const [otherOpen, setOtherOpen] = useState(false);
  const noteId = useId();
  const server: Record<CheckinField, unknown> = Object.fromEntries(
    CHECKIN_FIELDS.map((k) => [k, checkin?.[k] ?? (k === 'note' ? '' : null)]),
  ) as Record<CheckinField, unknown>;
  const val = <K extends CheckinField>(k: K) =>
    (k in draft ? draft[k] : server[k]) as NonNullable<CheckinPatch[K]> | null;
  // The note field shows the saved note (the draft over the server's row) until the user types; Save hands
  // it back. So a note set elsewhere (Claude, another device) shows as soon as the row carries it.
  const [editing, setEditing] = useState<string | null>(null);
  const note = editing ?? val('note') ?? '';
  const unsaved = (k: CheckinField) => k in failed;
  const headingId = useId();
  // Mounted blind (disabled before the day loaded): the first row to arrive decides the collapse, as it
  // would have at mount. Never later: a row arriving under a user mid-check-in leaves the form open.
  const [blind, setBlind] = useState(disabled && checkin === null);
  if (blind && checkin !== null) {
    setBlind(false);
    if (Object.keys(draft).length === 0) setCollapsed(isComplete(checkin));
  }
  // Edit unmounts the button it was pressed on: focus moves to the opened form, never to the page.
  const sectionRef = useRef<HTMLElement>(null);
  const focusOnOpen = useRef(false);
  useEffect(() => {
    if (collapsed || !focusOnOpen.current) return;
    focusOnOpen.current = false;
    sectionRef.current?.focus();
  }, [collapsed]);
  const noteTyped = editing !== null && editing.trim() !== (val('note') ?? '');
  const moreId = useId();
  useUnsaved(keysOf(failed).length > 0, sectionRef); // a tap whose save failed is only here

  if (collapsed && checkin)
    return (
      <div className="flex items-baseline justify-between gap-2">
        <Text size="sm" tone="muted" tabular>
          {titled ? 'Today' : 'Check-in'}
          {'\u00a0· '}
          {summaryOf(checkin)}
        </Text>
        <Button
          variant="quiet"
          size="sm"
          className="min-h-11"
          onClick={() => {
            focusOnOpen.current = true;
            setCollapsed(false);
          }}
        >
          Edit
        </Button>
      </div>
    );

  const sleep = val('sleepHours');
  const sleepIsChip = sleep !== null && (SLEEP_CHIPS as readonly number[]).includes(sleep);
  // Once Other is open it stays chosen while its stepper steps, even across a chip's value.
  const sleepChoice: SleepChoice | null =
    otherOpen || (sleep !== null && !sleepIsChip) ? 'other' : sleepIsChip ? sleep : null;
  const onSleep = (v: SleepChoice | null) => {
    if (v === 'other') return setOtherOpen(true);
    setOtherOpen(false);
    if (v === null && sleep === null) return; // closing an empty Other writes nothing
    send({ sleepHours: v });
  };
  const step = (d: number) => {
    const base = sleep ?? 7;
    const next = Math.min(SLEEP_MAX, Math.max(0, base + d));
    send({ sleepHours: next });
  };
  const failedNames = keysOf(failed);

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-labelledby={headingId}
      className="flex flex-col gap-3 outline-none"
    >
      <Text id={headingId} size="sm" weight="semibold" className={titled ? 'sr-only' : undefined}>
        Check-in
      </Text>
      <ScaleRow
        label="Sleep (hours, last night)"
        options={SLEEP}
        value={sleepChoice}
        onChange={onSleep}
        disabled={disabled}
        unsaved={unsaved('sleepHours')}
      />
      {sleepChoice === 'other' && (
        <div className="flex items-center gap-2" role="group" aria-label="Other sleep">
          <Button
            variant="ghost"
            size="sm"
            className="min-h-11 min-w-11"
            aria-label="Half an hour less"
            disabled={disabled || (sleep !== null && sleep <= 0)}
            onClick={() => step(-SLEEP_STEP)}
          >
            −
          </Button>
          <Text tabular aria-live="polite">
            {sleep === null ? '— h' : fmtSleep(sleep)}
          </Text>
          <Button
            variant="ghost"
            size="sm"
            className="min-h-11 min-w-11"
            aria-label="Half an hour more"
            disabled={disabled || (sleep !== null && sleep >= SLEEP_MAX)}
            onClick={() => step(SLEEP_STEP)}
          >
            +
          </Button>
        </div>
      )}
      <ScaleRow
        label="Sleep quality (1–5)"
        options={ONE_TO_FIVE}
        value={val('sleepQuality')}
        onChange={(v) => send({ sleepQuality: v })}
        disabled={disabled}
        fill
        unsaved={unsaved('sleepQuality')}
      />
      <ScaleRow
        label="Energy (1–5)"
        options={ONE_TO_FIVE}
        value={val('energy')}
        onChange={(v) => send({ energy: v })}
        disabled={disabled}
        fill
        unsaved={unsaved('energy')}
      />
      <ScaleRow
        label={`Neck pain (0–${NECK_PAIN_MAX})`}
        options={NECK}
        value={val('neckPain')}
        onChange={(v) => send({ neckPain: v })}
        disabled={disabled}
        fill
        unsaved={unsaved('neckPain')}
      />
      <ScaleRow
        label="Stomach"
        options={STOMACH}
        value={val('stomach')}
        onChange={(v) => send({ stomach: v })}
        disabled={disabled}
        unsaved={unsaved('stomach')}
      />
      <Button
        variant="quiet"
        size="sm"
        className="min-h-11 self-start"
        aria-expanded={more}
        aria-controls={moreId}
        onClick={() => setMore((m) => !m)}
      >
        {more ? 'Less' : 'More'}
      </Button>
      {/* "Less" only hides a note with unsaved text, so the update bar still sees it and "Show me" can open it. */}
      {(more || noteTyped) && (
        <div id={moreId} hidden={!more}>
          <div className="flex flex-col gap-3">
            <ScaleRow
              label="Mood (1–5)"
              options={ONE_TO_FIVE}
              value={val('mood')}
              onChange={(v) => send({ mood: v })}
              disabled={disabled}
              fill
              unsaved={unsaved('mood')}
            />
            <div className="flex flex-col gap-1">
              <label htmlFor={noteId}>
                <Text size="sm" tone="muted">
                  Note
                </Text>
              </label>
              <Textarea
                id={noteId}
                rows={2}
                autogrow
                className="scroll-mb-12" // scrolled to, it brings "Save note" under it clear of the dock
                value={note}
                disabled={disabled}
                maxLength={BODY_LIMITS.note}
                onChange={(e) => setEditing(e.target.value)}
              />
              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  className="min-h-11"
                  disabled={disabled || editing === null || note.trim() === (val('note') ?? '')}
                  onClick={() => {
                    send({ note: note.trim() });
                    setEditing(null); // the field now shows the draft, which holds this note
                  }}
                >
                  Save note
                </Button>
                {unsaved('note') && (
                  <Text size="xs" tone="danger">
                    Not saved
                  </Text>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
      {failedNames.length > 0 && (
        <LoadError onRetry={retry}>Couldn’t save the check-in. Your taps are kept.</LoadError>
      )}
    </section>
  );
}
