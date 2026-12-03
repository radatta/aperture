import { API_METHODS, AUTH_HEADER } from '@aperture/shared';
import type { ApiClient } from '@aperture/shared';
import { getAuthToken, notifyUnauthorized } from '../auth/tokenStore';
import { ApiError, MAX_RETRIES, retryDelayMs } from './retry';

// The minimal fetch surface we use — narrow enough that the global `fetch` satisfies it and a test can
// inject an in-process handler in its place.
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

// The HTTP implementation of ApiClient: each method is one RPC — POST /api/<method> with the positional
// args as the JSON body, the JSON response as the return value. Built from the shared API_METHODS list
// (the same list the handler validates against), so client and server can never drift.
export function createHttpClient(
  base: string,
  fetchImpl?: FetchLike,
  getToken: () => string | null = getAuthToken,
  onUnauthorized: () => void = notifyUnauthorized,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): ApiClient {
  const doFetch: FetchLike = fetchImpl ?? ((url, init) => fetch(url, init));

  async function rpc(method: string, args: unknown[]): Promise<unknown> {
    const body = JSON.stringify({ args });
    let sent: string | null = null; // the token the latest send carried
    // The token is read per send, not per call: a renew or a sign-out can land between a send and its retry.
    const send = () => {
      sent = getToken();
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (sent) headers[AUTH_HEADER] = `Bearer ${sent}`; // custom header — survives CloudFront OAC signing
      return doFetch(`${base}/api/${method}`, { method: 'POST', headers, body });
    };
    let signedIn: boolean | undefined; // whether the call began signed in
    // A 429 never ran (retry.ts → isThrottle), so every method retries it, writes included — but never
    // token-less for a call that began signed in: that session has ended, so it keeps the 429 it has.
    const sendRetrying = async () => {
      let r = await send();
      signedIn ??= sent !== null;
      for (let i = 0; r.status === 429 && i < MAX_RETRIES; i++) {
        await sleep(retryDelayMs(i));
        if (signedIn && !getToken()) break;
        r = await send();
      }
      return r;
    };
    let res = await sendRetrying();
    if (res.status === 401) {
      // A 401 on the token still current is the session gone server-side: re-auth, don't just fail. One for
      // a token a renew has since replaced is old news — a second renew and refetch burst would follow — so
      // it goes once more with the new one (throttles retried as any send). That is safe for a write because
      // every 401 on the RPC path today is lambdas/src/auth/verify.ts refusing the token before handleRpc
      // runs; failureStatus maps any "Unauthorized…" error to 401, so a handler must never throw one.
      // A session that ended meanwhile has nothing to renew.
      const now = getToken();
      if (now !== sent && now) res = await sendRetrying();
      if (res.status === 401 && getToken() === sent) onUnauthorized();
    }
    if (!res.ok)
      throw new ApiError((await refusal(res)) ?? `${method} failed (${res.status})`, res.status);
    const text = await res.text();
    return text ? JSON.parse(text) : undefined;
  }

  // A 400 is the backend refusing (index.ts: `{ error }` — "Part 2 isn’t finished…"), worded for the
  // user, so it's what the UI shows, as the stub's throw is. Anything else keeps the generic line.
  async function refusal(res: { status: number; text: () => Promise<string> }) {
    if (res.status !== 400) return null;
    try {
      const { error } = JSON.parse(await res.text()) as { error?: unknown };
      return typeof error === 'string' && error ? error : null;
    } catch {
      return null;
    }
  }

  // A trailing undefined is an omitted optional param, as it is in-process: JSON would turn it into null in
  // the args array, and null means something else (setTaskActual's reflection: undefined keeps, null clears).
  const omitTrailing = (args: unknown[]) => {
    let n = args.length;
    while (n > 0 && args[n - 1] === undefined) n--;
    return args.slice(0, n);
  };
  const client: Record<string, unknown> = {};
  for (const method of API_METHODS)
    client[method] = (...args: unknown[]) => rpc(method, omitTrailing(args));
  return client as unknown as ApiClient;
}
