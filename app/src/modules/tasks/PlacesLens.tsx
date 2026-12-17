import { useEffect, useId, useRef, useState } from 'react';
import { partsOf, partsSummary } from '@aperture/shared';
import type { Task } from '@aperture/shared';
import { Button, ButtonLink } from '../../components/Button';
import { Card } from '../../components/Card';
import { EmptyState } from '../../components/EmptyState';
import { LoadError } from '../../components/LoadError';
import { Text } from '../../components/Text';
import { CheckIcon } from '../../components/icons';
import { useRowAction } from '../../lib/useRowAction';
import { usePlaces } from '../../data/hooks/usePlaces';
import { useCheckOffErrand, useCreateTask } from '../../data/hooks/useTasks';
import { usePomodoro } from '../pomodoro/pomodoro-context';
import { useStopFocus } from '../pomodoro/useStopFocus';
import { CategoryTag } from './CategoryTag';
import { GroupHeader } from './GroupHeader';
import { TaskCard } from './TaskCard';
import { TaskTitleButton } from './TaskTitleButton';
import { COLLAPSE_AT, errandsByPlace } from './query';
import { useOpenTask } from './task-modal-context';
import { useFinishParent } from './useFinishParent';
import { useCollapsedGroups } from './useTaskQuery';

// How long "Add again" stays offered after a check-off: done is terminal, so a mis-tap is undone by a copy.
const RECEIPT_MS = 4000;
const CHECK_OFF_ERROR = 'Couldn’t check that off — try again.';

interface Group {
  slug: string;
  name: string;
  tasks: Task[];
}

// The Places lens: every open errand on each store's list, one group per place in the order you added them
// (Settings › Places), each list oldest first — the items the Shortcut's notification reads
// (errandsByPlace): a parent with open parts gives way to them, each part a row of its own. An errand dated
// this week, on today's plan or started shows here and on Week/Today; one with none of those lives only
// here (never the Backlog). One tap checks an errand or a part off (started then finished: no actual, never a
// calibration point), with a few seconds to Add it again; a parent whose parts are all done is a row
// again, with Mark done (parts.ts). `focus` is the store a link named (?place=, the Shortcut's
// tap-through): its group opens and scrolls into view.
export function PlacesLens({
  tasks,
  focus,
  pending,
  error,
  onRetry,
}: {
  tasks: Task[];
  focus: string | null;
  pending: boolean;
  error: boolean;
  onRetry: () => void;
}) {
  const placesQ = usePlaces();
  const roster = placesQ.data;
  // Without the roster the lists still show, headed by their link word — the line above says why.
  const rosterFailed = placesQ.isError && roster === undefined;
  const checkOff = useCheckOffErrand();
  const { timers } = usePomodoro();
  const stopFocus = useStopFocus();
  const again = useCreateTask();
  const finishParent = useFinishParent();
  const collapsed = useCollapsedGroups();
  const listRef = useRef<HTMLDivElement>(null);
  const action = useRowAction(listRef);
  const idBase = useId();
  // `at` is a nonce, so a second check-off re-arms the timer.
  const [receipt, setReceipt] = useState<{
    task: Task;
    at: number;
    failed?: boolean;
  } | null>(null);

  useEffect(() => {
    if (!receipt || receipt.failed) return;
    const id = setTimeout(() => setReceipt(null), RECEIPT_MS);
    return () => clearTimeout(id);
  }, [receipt]);

  const lists = errandsByPlace(tasks);
  const known = roster ?? [];
  const knownSlugs = new Set(known.map((p) => p.slug));
  const groups: Group[] = known.map((p) => ({
    slug: p.slug,
    name: p.name,
    tasks: lists.get(p.slug) ?? [],
  }));
  // A slug the roster doesn't hold (it failed, or a stale cache) still gets its list.
  for (const [slug, list] of lists)
    if (!knownSlugs.has(slug)) groups.push({ slug, name: `@${slug}`, tasks: list });
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const unfinished = (t: Task | undefined) =>
    !!t && t.status !== 'done' && t.status !== 'cancelled';
  // An emptied list stays while its receipt does (Add again lands back in it), and the linked one always.
  const shown = groups.filter(
    (g) => g.tasks.length > 0 || g.slug === focus || g.slug === receipt?.task.place,
  );
  const unknownFocus = !!focus && roster !== undefined && !groups.some((g) => g.slug === focus);
  const groupId = (slug: string) => `${idBase}-${slug}`;

  // Bring the linked list into view once it's drawn — once per link, not on every refetch.
  const scrolled = useRef<string | null>(null);
  const focusShown = !!focus && shown.some((g) => g.slug === focus);
  useEffect(() => {
    if (!focus || !focusShown || scrolled.current === focus) return;
    const list = document.getElementById(groupId(focus));
    if (!list) return; // the places are in, the tasks aren't: nothing is drawn yet
    scrolled.current = focus;
    list.scrollIntoView?.({ block: 'start' });
  });

  // A timer running on it stops first, as Done does: its minutes land, and a stop that fails checks nothing off. With
  // no signal even asking which timers run fails, so the words name a timer only if this page shows one on it.
  function check(task: Task) {
    void action.run(
      task.id,
      async () => {
        await stopFocus(task.id).catch((e: unknown) => {
          const shown = timers.some(({ session: s }) => s.kind === 'work' && s.taskId === task.id);
          throw shown ? e : new Error(CHECK_OFF_ERROR);
        });
        const done = await checkOff.mutateAsync(task).catch(() => {
          throw new Error(CHECK_OFF_ERROR);
        });
        setReceipt({ task: done, at: Date.now() });
      },
      true,
    );
  }
  // A parent whose parts are all done: its one action, as on the other lenses. A refusal (a part reopened
  // elsewhere) is said by name. Done, it takes a part's "Add again" with it — that would bring the part
  // back loose, not as a part.
  function markDone(task: Task) {
    void action.run(
      task.id,
      async () => {
        await finishParent.mutateAsync({ id: task.id, parts: partsOf(tasks, task.id) });
        setReceipt((r) => (r?.task.parentId === task.id ? null : r));
      },
      true,
    );
  }
  async function addAgain(task: Task) {
    try {
      const { title, categoryId, estimateMin, bufferMin, notes, place, parentId } = task;
      const copy = { title, categoryId, estimateMin, bufferMin, notes };
      // A part comes back as a part while its parent is open (it takes the parent's place); else it's a
      // loose errand on the same list.
      await again.mutateAsync(
        parentId && unfinished(byId.get(parentId)) ? { ...copy, parentId } : { ...copy, place },
      );
      setReceipt(null);
    } catch {
      setReceipt({ task, at: Date.now(), failed: true }); // stays until dismissed by the next action
    }
  }

  const rosterError = rosterFailed && (
    <LoadError onRetry={() => void placesQ.refetch()}>
      Couldn’t load your places — lists show by their link word.
    </LoadError>
  );
  const waiting = pending || (placesQ.isPending && !rosterFailed);

  if (waiting || error || (shown.length === 0 && !unknownFocus))
    return (
      <div ref={listRef} tabIndex={-1} className="flex flex-col gap-3 outline-none">
        {rosterError}
        {roster !== undefined && known.length === 0 && !waiting && !error ? (
          <EmptyState
            title="No places yet."
            action={
              <ButtonLink to="/settings#places" size="sm">
                Open Settings
              </ButtonLink>
            }
          >
            Add a store in Settings › Places, then put errands on its list from the bar below: a
            title, then “ | @” and the store’s link word.
          </EmptyState>
        ) : (
          <EmptyState pending={waiting} error={error} onRetry={onRetry} title="No errands.">
            {known[0]
              ? `Put one on a list from the bar below — “milk | @${known[0].slug}”.`
              : 'Put one on a list from the bar below: a title, then “ | @” and the store’s link word.'}
          </EmptyState>
        )}
      </div>
    );

  return (
    <div ref={listRef} tabIndex={-1} className="flex flex-col gap-4 outline-none">
      {rosterError}
      <div ref={action.lineRef} role="status">
        {action.failed && (
          <Text size="sm" tone="danger">
            {action.message ?? CHECK_OFF_ERROR}
          </Text>
        )}
      </div>
      {unknownFocus && (
        <Text size="sm" tone="gold">
          No place “{focus}” — it may have been renamed or deleted in Settings › Places.
        </Text>
      )}
      {shown.map((g) => {
        const key = `places:${g.slug}`;
        const big = g.tasks.length >= COLLAPSE_AT;
        const linked = g.slug === focus;
        const open = linked || !collapsed.isCollapsed(key, big);
        return (
          <section
            key={g.slug}
            id={groupId(g.slug)}
            aria-label={g.name}
            className="flex scroll-mt-4 flex-col gap-2"
          >
            <GroupHeader
              label={g.name}
              count={g.tasks.length}
              isOpen={open}
              // The linked list stays open: it's the one you came for.
              onToggle={linked ? undefined : () => collapsed.toggle(key, big)}
            />
            {open && g.tasks.length === 0 && (
              <Text size="sm" tone="muted">
                Nothing on this list.
              </Text>
            )}
            {open &&
              g.tasks.map((t) => {
                const parts = partsOf(tasks, t.id);
                // A parent here has no open parts left (else they'd stand in for it): Mark done once
                // they're all done; every part dropped, the editor says to drop it too.
                if (parts.length)
                  return (
                    <TaskCard
                      key={t.id}
                      task={t}
                      showParts
                      actions={
                        partsSummary(parts).allDone ? (
                          // min-h-11: as thumb-sized as the checks beside it (44px).
                          <Button
                            size="sm"
                            className="min-h-11"
                            disabled={action.isBusy(t.id)}
                            onClick={() => markDone(t)}
                          >
                            Mark done
                          </Button>
                        ) : undefined
                      }
                    />
                  );
                return (
                  <ErrandRow
                    key={t.id}
                    task={t}
                    parent={t.parentId ? byId.get(t.parentId) : undefined}
                    busy={action.isBusy(t.id)}
                    onCheck={() => check(t)}
                  />
                );
              })}
            {receipt?.task.place === g.slug && (
              <Receipt
                task={receipt.task}
                failed={!!receipt.failed}
                busy={again.isPending}
                onAddAgain={() => void addAgain(receipt.task)}
              />
            )}
          </section>
        );
      })}
    </div>
  );
}

// One errand (or an errand's part): a thumb-sized check (44px) and the title, which opens the editor like
// any task row. A part says whose it is.
function ErrandRow({
  task,
  parent,
  busy,
  onCheck,
}: {
  task: Task;
  parent: Task | undefined;
  busy: boolean;
  onCheck: () => void;
}) {
  const openTask = useOpenTask();
  const titleRef = useRef<HTMLButtonElement>(null);
  return (
    <Card className="flex items-center gap-1 py-1 pl-1 pr-3.5">
      <button
        type="button"
        aria-label={`Check off ${task.title}`}
        disabled={busy}
        onClick={onCheck}
        className="group flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-ink-muted transition hover:text-teal disabled:opacity-50"
      >
        <span className="flex h-6 w-6 items-center justify-center rounded-full border-2 border-current">
          <CheckIcon size={13} className="opacity-0 transition group-hover:opacity-100" />
        </span>
      </button>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-1.5">
        <TaskTitleButton
          task={task}
          ref={titleRef}
          onOpen={() => openTask?.(task, 'view', titleRef.current)}
        />
        <div className="flex flex-wrap items-center gap-x-2">
          {parent && (
            <Text size="xs" tone="muted" className="min-w-0 truncate">
              part of {parent.title}
            </Text>
          )}
          <CategoryTag categoryId={task.categoryId} />
        </div>
      </div>
    </Card>
  );
}

function Receipt({
  task,
  failed,
  busy,
  onAddAgain,
}: {
  task: Task;
  failed: boolean;
  busy: boolean;
  onAddAgain: () => void;
}) {
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 pl-3">
      <Text size="sm" tone={failed ? 'danger' : 'teal'}>
        {failed ? `Couldn’t add “${task.title}” back — try again.` : `Checked off “${task.title}”.`}
      </Text>
      <Button variant="ghost" size="sm" disabled={busy} onClick={onAddAgain}>
        Add again
      </Button>
    </div>
  );
}
