import { usePomodoro } from './pomodoro-context';

// Said where the finish was asked for; the timer's own row says it too.
export const STOP_FOCUS_ERROR = 'Couldn’t stop its timer — try again.';

// Stops the focus timers on these tasks before a one-tap finish (an errand's check-off, a parent's Mark done), so
// their minutes land and none runs on against a finished task. Throws, in words to show as they are, when a stop
// didn't land: the caller then finishes nothing.
export function useStopFocus(): (taskIds: string[]) => Promise<void> {
  const { timers, stop } = usePomodoro();
  return async (taskIds) => {
    for (const { session } of timers)
      if (session.kind === 'work' && session.taskId && taskIds.includes(session.taskId))
        await stop(session.id).catch(() => {
          throw new Error(STOP_FOCUS_ERROR);
        });
  };
}
