import type { QueryClient } from '@tanstack/react-query';
import { whenQuiet } from '../../data/calls';
import { hasKeptText } from '../../lib/useFieldSave';
import { hasUnsaved } from './typedFields';

export type Stake = 'text' | 'kept' | 'failed' | 'busy' | 'timer';

// The update tap's one decision: what a reload right now would lose. Nothing → it reloads at once; anything → the
// bar asks first. It waits for saves to finish and only then looks at the text, because a failed capture puts its
// words back in the field. `hasPausedTimer` is a function so it reads the timers as they are after the wait.
export async function atStake(qc: QueryClient, hasPausedTimer: () => boolean): Promise<Stake[]> {
  const settled = await whenQuiet(qc);
  const stakes: Stake[] = [];
  if (settled !== 'quiet') stakes.push(settled);
  if (hasUnsaved()) stakes.push('text');
  if (hasKeptText()) stakes.push('kept'); // its page is closed, so there is nowhere for "Show me" to go
  if (hasPausedTimer()) stakes.push('timer'); // a pause lives on this page only
  return stakes;
}
