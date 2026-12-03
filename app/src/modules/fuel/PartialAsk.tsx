import { useState } from 'react';
import { FUEL_PARTIAL_BELOW_CAL } from '@aperture/shared';
import { Button } from '../../components/Button';
import { LoadError } from '../../components/LoadError';
import { Text } from '../../components/Text';

const n = (x: number) => Math.round(x).toLocaleString('en-US');

// "Did you log everything?": Yes keeps the day in the stats (partial false), No marks it partial.
export function PartialAsk({ onAnswer }: { onAnswer: (partial: boolean) => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<boolean | null>(null);
  const answer = async (partial: boolean) => {
    setBusy(true);
    // The error (and its focused Retry) stays mounted while a retry is in flight.
    try {
      await onAnswer(partial);
      setFailed(null);
    } catch {
      setFailed(partial);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="group" aria-label="Did you log everything?" className="flex flex-col gap-2">
      <Text size="sm">Under {n(FUEL_PARTIAL_BELOW_CAL)} cal — did you log everything?</Text>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="ghost"
          size="sm"
          className="min-h-11"
          aria-disabled={busy || undefined}
          onClick={() => !busy && void answer(false)}
        >
          Yes, it was a light day
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="min-h-11"
          aria-disabled={busy || undefined}
          onClick={() => !busy && void answer(true)}
        >
          No, mark partial
        </Button>
      </div>
      {failed !== null && (
        <LoadError onRetry={() => !busy && void answer(failed)}>
          Couldn’t save that answer.
        </LoadError>
      )}
    </div>
  );
}
