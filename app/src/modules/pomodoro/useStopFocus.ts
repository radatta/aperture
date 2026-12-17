import { TimersUnreadError, usePomodoro } from './pomodoro-context';

// Said where the finish was asked for; a timer that didn't stop says it on its own row too.
export const STOP_FOCUS_ERROR = 'Couldn’t stop its timer — try again.';

// stopWork for a one-tap finish (an errand's check-off, a parent's Mark done): its timers stop, and their minutes
// land, first. One silent on another device for 90 s is left to its own prompt (lenses.md D8). Throws, in words to
// show as they are, when the check or a stop didn't land: the caller then finishes nothing. `unread` is what to say
// when even asking which timers run failed (no signal) and this page shows none on them.
export function useStopFocus(): (taskIds: string | string[], unread?: string) => Promise<void> {
  const { timers, stopWork } = usePomodoro();
  return async (taskIds, unread = STOP_FOCUS_ERROR) => {
    await stopWork(taskIds).catch((e: unknown) => {
      const ids = [taskIds].flat();
      const shown = timers.some(
        ({ session: s }) => s.kind === 'work' && s.taskId !== null && ids.includes(s.taskId),
      );
      throw new Error(e instanceof TimersUnreadError && !shown ? unread : STOP_FOCUS_ERROR);
    });
  };
}
