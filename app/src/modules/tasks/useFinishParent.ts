import { useMutation } from '@tanstack/react-query';
import { partsSummary } from '@aperture/shared';
import type { Task } from '@aperture/shared';
import { useTransitionTask } from '../../data/hooks/useTasks';
import { useStopFocus } from '../pomodoro/useStopFocus';

// A parent's Mark done, from its card, the editor or Places. A part dropped here, or finished on another device, can
// leave its focus timer running: those stop first, each logged to its own part, and a stop that fails leaves the
// parent open. A part still open keeps its timer — the finish below is refused over it, by name. If it isn't refused,
// that part was finished elsewhere and this page hadn't heard: its timer stops after. One mutation, so the update bar
// sees a write in flight the whole way.
export function useFinishParent() {
  const transition = useTransitionTask();
  const stopFocus = useStopFocus();
  return useMutation({
    mutationFn: async ({ id, parts }: { id: string; parts: Task[] }) => {
      const open = partsSummary(parts).open.map((p) => p.id);
      await stopFocus([id, ...parts.map((p) => p.id).filter((partId) => !open.includes(partId))]);
      const done = await transition.mutateAsync({ id, to: 'done' });
      // Done already, so a stop that fails here isn't this tap's failure: the timer stays in the dock, with its Stop.
      if (open.length) await stopFocus(open).catch(() => {});
      return done;
    },
  });
}
