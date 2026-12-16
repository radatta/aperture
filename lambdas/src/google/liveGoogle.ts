import {
  SSMClient,
  GetParameterCommand,
  PutParameterCommand,
  DeleteParameterCommand,
} from '@aws-sdk/client-ssm';
import type { PulledEvent } from '@aperture/shared';
import { EventGoneError, PullIncompleteError } from './gateway';
import type {
  AccountState,
  BusyResult,
  CalendarInfo,
  EventChangesInput,
  EventDelta,
  GoogleGateway,
  InsertEventInput,
  PatchEventInput,
} from './gateway';
import { normalizeEvents, toPulledEvent, type GcalEvent } from './normalize';

// The live gateway: real Google REST (via global fetch — Node 22) + SSM for creds and per-account
// refresh tokens. Rolled by hand rather than pulling in `googleapis` (huge): token exchange + a handful
// of REST calls, the same OAuth shape already hand-rolled for Cognito. Wired ONLY in index.ts and pushDispatch.ts.

const SCOPES = 'openid email https://www.googleapis.com/auth/calendar.events';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/calendar/v3';

export interface LiveGoogleConfig {
  stage: string;
  appUrl: string; // e.g. https://aperture.example — redirect_uri is <appUrl>/api/google/callback
}

interface AccessCacheEntry {
  token: string;
  expiresAtMs: number;
}

// invalid_grant (dead refresh token) is a recoverable, expected state — tagged so callers can mark the
// account reconnect-required rather than crashing the whole read.
class InvalidGrantError extends Error {
  constructor() {
    super('invalid_grant');
  }
}

// Per-call cap on a Google fetch. Calendar writes now ride task writes (auto-sync): a hung call must fail
// into gcalSyncError well inside the Lambda's own timeout, not take the whole request down with it.
const GOOGLE_TIMEOUT_MS = 4_000;
// A first (token-less) pull reads events ending in the last week plus everything ahead — an older event
// is past due anyway. Google only allows timeMin on the token-less request.
const FULL_SYNC_LOOKBACK_MS = 7 * 86_400_000;

class SyncTokenGoneError extends Error {}

// A page (or its body) cut off by the pull's budget rather than a slow call reads as running out of time.
const budgetCut =
  (left: number) =>
  (e: unknown): never => {
    if (e instanceof Error && e.name === 'TimeoutError' && left < GOOGLE_TIMEOUT_MS)
      throw new PullIncompleteError();
    throw e;
  };

export class LiveGoogle implements GoogleGateway {
  private clientCreds: { clientId: string; clientSecret: string } | null = null;
  private readonly access = new Map<string, AccessCacheEntry>();

  constructor(
    private readonly ssm: SSMClient,
    private readonly cfg: LiveGoogleConfig,
  ) {}

  private param(suffix: string): string {
    return `/aperture/${this.cfg.stage}/google/${suffix}`;
  }
  private tokenParam(sub: string): string {
    return this.param(`tokens/${sub}/refresh_token`);
  }
  private get redirectUri(): string {
    return `${this.cfg.appUrl}/api/google/callback`;
  }

  private async getParam(name: string, decrypt: boolean): Promise<string | null> {
    try {
      const res = await this.ssm.send(
        new GetParameterCommand({ Name: name, WithDecryption: decrypt }),
      );
      return res.Parameter?.Value ?? null;
    } catch (err) {
      if (err instanceof Error && err.name === 'ParameterNotFound') return null;
      throw err;
    }
  }

  private async getClientCreds(): Promise<{ clientId: string; clientSecret: string }> {
    if (this.clientCreds) return this.clientCreds;
    const [clientId, clientSecret] = await Promise.all([
      this.getParam(this.param('client_id'), true),
      this.getParam(this.param('client_secret'), true),
    ]);
    if (!clientId || !clientSecret) throw new Error('Google client credentials not configured');
    this.clientCreds = { clientId, clientSecret };
    return this.clientCreds;
  }

  // Exchange a refresh token for a short-lived access token, cached per account until ~1 min before
  // expiry. A dead token surfaces as InvalidGrantError.
  private async getAccessToken(sub: string): Promise<string> {
    const cached = this.access.get(sub);
    if (cached && cached.expiresAtMs > Date.now() + 60_000) return cached.token;

    const refreshToken = await this.getParam(this.tokenParam(sub), true);
    if (!refreshToken) throw new Error(`No token for account ${sub}`);
    const { clientId, clientSecret } = await this.getClientCreds();

    const res = await fetch(TOKEN_URL, {
      signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (body.error === 'invalid_grant') throw new InvalidGrantError();
      throw new Error(`Token refresh failed (${res.status})`);
    }
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.access.set(sub, {
      token: json.access_token,
      expiresAtMs: Date.now() + json.expires_in * 1000,
    });
    return json.access_token;
  }

  private async api(sub: string, path: string, init?: RequestInit): Promise<Response> {
    const token = await this.getAccessToken(sub);
    return fetch(`${API}${path}`, {
      signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
      ...init,
      headers: { authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
    });
  }

  async buildConsentUrl(signedState: string): Promise<string> {
    const { clientId } = await this.getClientCreds();
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: SCOPES,
      access_type: 'offline',
      prompt: 'consent', // force a refresh_token every time
      include_granted_scopes: 'true',
      state: signedState,
    });
    return `${AUTH_URL}?${params.toString()}`;
  }

  async exchangeCode(code: string): Promise<{ sub: string; email: string; refreshToken: string }> {
    const { clientId, clientSecret } = await this.getClientCreds();
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: this.redirectUri,
        grant_type: 'authorization_code',
      }),
    });
    if (!res.ok) throw new Error(`Code exchange failed (${res.status})`);
    const json = (await res.json()) as { refresh_token?: string; id_token?: string };
    if (!json.refresh_token || !json.id_token) throw new Error('No refresh token in exchange');
    // id_token came straight from Google's token endpoint over TLS — decode for sub/email, no JWKS verify.
    const claims = decodeIdToken(json.id_token);
    return { sub: claims.sub, email: claims.email, refreshToken: json.refresh_token };
  }

  async storeRefreshToken(sub: string, refreshToken: string): Promise<void> {
    await this.ssm.send(
      new PutParameterCommand({
        Name: this.tokenParam(sub),
        Value: refreshToken,
        Type: 'SecureString',
        Overwrite: true,
      }),
    );
    this.access.delete(sub);
  }

  async removeAccount(sub: string): Promise<void> {
    this.access.delete(sub);
    try {
      await this.ssm.send(new DeleteParameterCommand({ Name: this.tokenParam(sub) }));
    } catch (err) {
      if (!(err instanceof Error && err.name === 'ParameterNotFound')) throw err;
    }
  }

  async getAccountState(sub: string): Promise<AccountState> {
    const refreshToken = await this.getParam(this.tokenParam(sub), true);
    if (!refreshToken) return { connected: false, reconnectRequired: false };
    try {
      await this.getAccessToken(sub);
      return { connected: true, reconnectRequired: false };
    } catch (err) {
      if (err instanceof InvalidGrantError) return { connected: true, reconnectRequired: true };
      throw err;
    }
  }

  async listCalendars(sub: string): Promise<CalendarInfo[]> {
    const res = await this.api(sub, '/users/me/calendarList?minAccessRole=reader');
    if (!res.ok) throw new Error(`calendarList failed (${res.status})`);
    const json = (await res.json()) as {
      items?: { id: string; summary?: string; primary?: boolean }[];
    };
    return (json.items ?? []).map((c) => ({
      calendarId: c.id,
      summary: c.summary ?? c.id,
      primary: !!c.primary,
    }));
  }

  async listBusy(
    sub: string,
    calendarId: string,
    timeMinMs: number,
    timeMaxMs: number,
  ): Promise<BusyResult> {
    const items: GcalEvent[] = [];
    let pageToken: string | undefined;
    do {
      const q = new URLSearchParams({
        timeMin: new Date(timeMinMs).toISOString(),
        timeMax: new Date(timeMaxMs).toISOString(),
        singleEvents: 'true',
        orderBy: 'startTime',
        maxResults: '250',
      });
      if (pageToken) q.set('pageToken', pageToken);
      const res = await this.api(sub, `/calendars/${encodeURIComponent(calendarId)}/events?${q}`);
      if (!res.ok) throw new Error(`events.list failed (${res.status})`);
      const json = (await res.json()) as { items?: GcalEvent[]; nextPageToken?: string };
      items.push(...(json.items ?? []));
      pageToken = json.nextPageToken;
    } while (pageToken);
    return normalizeEvents(items);
  }

  async listEventChanges(input: EventChangesInput): Promise<EventDelta> {
    try {
      return await this.pageChanges(input, input.syncToken);
    } catch (e) {
      // 410: the token expired — Google says clear it and sync in full.
      if (e instanceof SyncTokenGoneError) return this.pageChanges(input, null);
      throw e;
    }
  }
  // The query is the SAME on every request of a sync (Google's rule): singleEvents=false (we never create
  // recurring events, and expanding someone's unbounded series is how a pull would blow its budget) and
  // showDeleted=true (required with a token; set on the full sync too so deletions read the same).
  private async pageChanges(
    input: EventChangesInput,
    syncToken: string | null,
  ): Promise<EventDelta> {
    const events: PulledEvent[] = [];
    const timeMin = new Date(Date.now() - FULL_SYNC_LOOKBACK_MS).toISOString();
    let pageToken: string | undefined;
    for (;;) {
      const left = input.deadlineMs - Date.now();
      if (left <= 0) throw new PullIncompleteError();
      const q = new URLSearchParams({
        singleEvents: 'false',
        showDeleted: 'true',
        maxResults: '250',
      });
      if (syncToken) q.set('syncToken', syncToken);
      else q.set('timeMin', timeMin);
      if (pageToken) q.set('pageToken', pageToken);
      // Each page gets what's left of the budget (at most the usual per-call cap); cut off by the budget
      // rather than a slow call, it reads as having run out of time.
      const res = await this.api(
        input.sub,
        `/calendars/${encodeURIComponent(input.calendarId)}/events?${q}`,
        { signal: AbortSignal.timeout(Math.min(GOOGLE_TIMEOUT_MS, left)) },
      ).catch(budgetCut(left));
      if (res.status === 410 && syncToken) {
        await res.body?.cancel(); // free the connection before the full re-sync
        throw new SyncTokenGoneError();
      }
      if (!res.ok) throw new Error(`events.list failed (${res.status})`);
      const json = (await res.json().catch(budgetCut(left))) as {
        items?: GcalEvent[];
        nextPageToken?: string;
        nextSyncToken?: string;
      };
      for (const item of json.items ?? []) {
        const ev = toPulledEvent(item, Date.now());
        if (ev) events.push(ev);
      }
      if (json.nextPageToken) {
        pageToken = json.nextPageToken;
        continue;
      }
      if (!json.nextSyncToken) throw new Error('events.list returned no sync token');
      return { events, syncToken: json.nextSyncToken, full: !syncToken };
    }
  }

  // A parent's due marker (docs/areas/tasks/parts.md D13): free, so it never reads as busy, and graphite
  // (event colour "8"), so it reads apart from the work blocks around it. The colour is never read back.
  async insertEvent(input: InsertEventInput): Promise<{ eventId: string; updatedMs: number }> {
    const res = await this.api(
      input.sub,
      `/calendars/${encodeURIComponent(input.calendarId)}/events`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          summary: input.title,
          start: { dateTime: new Date(input.startMs).toISOString() },
          end: { dateTime: new Date(input.endMs).toISOString() },
          ...(input.marker && markerLook(true)),
          ...(input.taskId && {
            extendedProperties: { private: { apertureTaskId: input.taskId } },
          }),
          reminders: POPUP_AT_START,
        }),
      },
    );
    if (!res.ok) throw new Error(`events.insert failed (${res.status})`);
    const json = (await res.json()) as { id: string; updated?: string };
    return { eventId: json.id, updatedMs: updatedOf(json) };
  }

  async deleteEvent(input: { sub: string; calendarId: string; eventId: string }): Promise<void> {
    const res = await this.api(
      input.sub,
      `/calendars/${encodeURIComponent(input.calendarId)}/events/${encodeURIComponent(input.eventId)}`,
      { method: 'DELETE' },
    );
    // 410 Gone = already deleted; treat as success (idempotent).
    if (!res.ok && res.status !== 410 && res.status !== 404) {
      throw new Error(`events.delete failed (${res.status})`);
    }
  }

  async patchEvent(input: PatchEventInput): Promise<{ updatedMs: number }> {
    // Every patch carries the popup, so events made before it pick it up on their next edit (no backfill).
    const body: Record<string, unknown> = { reminders: POPUP_AT_START };
    if (input.title !== undefined) body.summary = input.title;
    // `date: null` because a patch MERGES nested objects: on an event made all-day in Google, a bare
    // dateTime would sit beside its `date` (Google rejects both). Null deletes a field in a patch.
    if (input.startMs !== undefined)
      body.start = { date: null, dateTime: new Date(input.startMs).toISOString() };
    if (input.endMs !== undefined)
      body.end = { date: null, dateTime: new Date(input.endMs).toISOString() };
    if (input.marker !== undefined) Object.assign(body, markerLook(input.marker));
    const res = await this.api(
      input.sub,
      `/calendars/${encodeURIComponent(input.calendarId)}/events/${encodeURIComponent(input.eventId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    if (res.status === 404 || res.status === 410) throw new EventGoneError(input.eventId);
    if (!res.ok) throw new Error(`events.patch failed (${res.status})`);
    // An event deleted in Google lingers as status "cancelled"; a patch that doesn't set status leaves
    // it deleted, so treat it as gone (the caller re-creates).
    const json = (await res.json()) as { status?: string; updated?: string };
    if (json.status === 'cancelled') throw new EventGoneError(input.eventId);
    return { updatedMs: updatedOf(json) };
  }
}

// Google's `updated` for a write we made (falls back to now if absent — then the next echo may read as
// stale, which only delays a concurrent Google change to the delta after).
function updatedOf(json: { updated?: string }): number {
  const ms = json.updated ? Date.parse(json.updated) : NaN;
  return Number.isFinite(ms) ? ms : Date.now();
}

function decodeIdToken(idToken: string): { sub: string; email: string } {
  const payload = idToken.split('.')[1];
  if (!payload) throw new Error('Malformed id_token');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    sub?: string;
    email?: string;
  };
  if (!claims.sub || !claims.email) throw new Error('id_token missing sub/email');
  return { sub: claims.sub, email: claims.email };
}

export function createLiveGoogle(cfg: LiveGoogleConfig): LiveGoogle {
  return new LiveGoogle(new SSMClient({}), cfg);
}

export const MARKER_COLOR_ID = '8'; // graphite
// Google's alert at the event's start (reminders.md → D9): a timed task's block ends at its due time, so
// this is "start working", and the Web Push at the due time is the other half. Overrides are relative to
// start only. Constant, no toggle — reverting is this line.
export const POPUP_AT_START = { useDefault: false, overrides: [{ method: 'popup', minutes: 0 }] };
// How an event shows: a marker is free + graphite; back to a block is busy with the calendar's own
// colour (`colorId: null` deletes the override in a patch).
const markerLook = (marker: boolean) =>
  marker
    ? { transparency: 'transparent', colorId: MARKER_COLOR_ID }
    : { transparency: 'opaque', colorId: null };
