// A compare-and-set write that lost a race re-reads and tries again after a full-jitter backoff (25 ms
// doubling, at most 200 ms a wait). Shared by capture's token counter and Fuel's steps row.
const CAS_BACKOFF_MS = 25;
const CAS_BACKOFF_MAX_MS = 200;
export const backoff = (attempt: number) =>
  new Promise<void>((r) =>
    setTimeout(r, Math.random() * Math.min(CAS_BACKOFF_MAX_MS, CAS_BACKOFF_MS * 2 ** attempt)),
  );

// Every try lost: nothing this write did landed. A route answers 409, never a generic 500.
export class CasBusyError extends Error {
  constructor(message = 'Busy — try again', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CasBusyError';
  }
}
