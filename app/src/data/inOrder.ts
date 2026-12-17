import type { QueryClient } from '@tanstack/react-query';

// Writes to one row, one at a time, in the order they were made. The server reads a row and puts it back whole, so
// two at once could undo each other. The fresh read before a resend (useFieldSave) takes a turn too: asked while a
// write is out, it could answer with the row from before it. Not TanStack's mutation `scope`: that holds the next write
// until the app is visible again, and iOS may close it first.
// A turn never waits for another turn on its row: both would wait for good. Nothing times a request out, so one that
// never answers holds its row's later turns.
const tails = new WeakMap<QueryClient, Map<string, Promise<unknown>>>();

export function inOrder<T>(qc: QueryClient, row: string, write: () => Promise<T>): Promise<T> {
  const rows = tails.get(qc) ?? new Map<string, Promise<unknown>>();
  tails.set(qc, rows);
  const turn = (rows.get(row) ?? Promise.resolve()).then(write, write); // one that failed doesn't stop the next
  rows.set(row, turn);
  return turn;
}
