import { usePomodoro } from './pomodoro-context';

// Said where the finish was asked for; a timer that didn't stop says it on its own row too.
export const STOP_FOCUS_ERROR = 'Couldn’t stop its timer — try again.';

// stopWork for a one-tap finish (an errand's check-off, a parent's Mark done): no timer runs on against a finished
// task, and its minutes land first. Throws, in words to show as they are, when the check or a stop didn't land: the
// caller then finishes nothing.
export function useStopFocus(): (taskIds: string | string[]) => Promise<void> {
  const { stopWork } = usePomodoro();
  return async (taskIds) => {
    await stopWork(taskIds).catch(() => {
      throw new Error(STOP_FOCUS_ERROR);
    });
  };
}
