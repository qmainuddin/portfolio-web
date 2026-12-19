/**
 * Postgres storage for overseas visitor logs, notification emails and admin access logs.
 * Uses DATABASE_URL (the stack Postgres on the VPS). Tables are created on first use.
 *
 * The server keeps the last 30 days of visitors in memory for fast updates; every change is
 * written to the database within a few seconds. If the database is briefly unreachable,
 * writes wait in a bounded in-memory queue and are retried.
 */
import pg from 'pg';
import type { VisitorRecord, VisitorEvent, EmailLogEntry, AccessLogEntry } from './visitors';

let pool: pg.Pool | null = null;
let ready: Promise<void> | null = null;
let lastError = '';
let downUntil = 0;

export function dbEnabled(): boolean {
  return !!process.env.DATABASE_URL && !process.env.VITEST && process.env.NODE_ENV !== 'test';
}

export function dbHealthy(): boolean {
  return dbEnabled() && Date.now() >= downUntil;
}

export function dbStatus(): string {
  if (!dbEnabled()) return 'memory only (DATABASE_URL not set)';
  if (!dbHealthy()) return `database unreachable (${lastError}); changes queued for retry`;
  return 'database';
}

function getPool(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000 });
    pool.on('error', err => console.warn('[VisitorDB] pool error:', err.message));
  }
  return pool;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS visitors (
  visitor_id      text PRIMARY KEY,
  country_code    text,
  country         text,
  city            text,
  ip              text,
  first_seen_at   timestamptz NOT NULL,
  last_signal_at  timestamptz NOT NULL,
  last_activity   text,
  data            jsonb NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS visitors_last_signal_idx ON visitors (last_signal_at DESC);
CREATE TABLE IF NOT EXISTS visitor_events (
  id          bigserial PRIMARY KEY,
  visitor_id  text NOT NULL,
  tab_id      text,
  at          timestamptz NOT NULL,
  text        text NOT NULL
);
CREATE INDEX IF NOT EXISTS visitor_events_visitor_idx ON visitor_events (visitor_id, at);
CREATE TABLE IF NOT EXISTS visitor_emails (
  id             bigserial PRIMARY KEY,
  kind           text NOT NULL,
  sent_at        timestamptz NOT NULL DEFAULT now(),
  subject        text,
  visitor_count  int,
  ok             boolean
);
CREATE INDEX IF NOT EXISTS visitor_emails_sent_idx ON visitor_emails (sent_at DESC);
CREATE TABLE IF NOT EXISTS admin_access (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  kind        text NOT NULL,
  ip          text,
  location    text,
  user_agent  text,
  view        text,
  details     jsonb
);
CREATE INDEX IF NOT EXISTS admin_access_at_idx ON admin_access (at DESC);
CREATE TABLE IF NOT EXISTS visitor_state (
  key    text PRIMARY KEY,
  value  jsonb NOT NULL
);`;

function markDown(err: unknown): void {
  lastError = (err as any)?.message || String(err);
  downUntil = Date.now() + 60 * 1000;
}

export function ensureSchema(): Promise<void> {
  if (!ready) {
    ready = getPool()
      .query(SCHEMA)
      .then(() => {
        downUntil = 0;
      })
      .catch(err => {
        ready = null;
        markDown(err);
        throw err;
      });
  }
  return ready;
}

export async function loadRecent(sinceIso: string): Promise<{ visitors: VisitorRecord[]; state: Record<string, unknown> }> {
  await ensureSchema();
  const p = getPool();
  const v = await p.query('SELECT data FROM visitors WHERE last_signal_at >= $1', [sinceIso]);
  const s = await p.query('SELECT key, value FROM visitor_state');
  const state: Record<string, unknown> = {};
  for (const r of s.rows) state[r.key] = r.value;
  return { visitors: v.rows.map(r => r.data as VisitorRecord), state };
}

export async function countVisitors(): Promise<number> {
  await ensureSchema();
  const r = await getPool().query('SELECT count(*)::int AS n FROM visitors');
  return r.rows[0].n;
}

// ---------------------------------------------------------------------------
// Write queue
// ---------------------------------------------------------------------------
const MAX_QUEUED_EVENTS = 20000;
const queue = {
  visitors: new Map<string, VisitorRecord>(),
  events: [] as { visitorId: string; event: VisitorEvent }[],
  emails: [] as EmailLogEntry[],
  access: [] as { entry: AccessLogEntry; details: unknown }[],
  state: null as Record<string, unknown> | null,
};
let flushing: Promise<void> | null = null;

export function queueWrite(part: {
  visitors?: VisitorRecord[];
  events?: { visitorId: string; event: VisitorEvent }[];
  email?: EmailLogEntry;
  access?: { entry: AccessLogEntry; details: unknown };
  state?: Record<string, unknown>;
}): void {
  if (!dbEnabled()) return;
  part.visitors?.forEach(v => queue.visitors.set(v.visitorId, v));
  if (part.events?.length) {
    queue.events.push(...part.events);
    if (queue.events.length > MAX_QUEUED_EVENTS) queue.events.splice(0, queue.events.length - MAX_QUEUED_EVENTS);
  }
  if (part.email) queue.emails.push(part.email);
  if (part.access) queue.access.push(part.access);
  if (part.state) queue.state = part.state;
  void flush();
}

export function flush(): Promise<void> {
  if (!dbEnabled()) return Promise.resolve();
  if (flushing) return flushing;
  if (!dbHealthy()) return Promise.resolve();
  flushing = doFlush().finally(() => {
    flushing = null;
  });
  return flushing;
}

async function doFlush(): Promise<void> {
  const visitors = [...queue.visitors.values()];
  const events = queue.events.slice();
  const emails = queue.emails.slice();
  const access = queue.access.slice();
  const state = queue.state;
  if (!visitors.length && !events.length && !emails.length && !access.length && !state) return;

  let client: pg.PoolClient | null = null;
  try {
    await ensureSchema();
    client = await getPool().connect();
    await client.query('BEGIN');
    for (const v of visitors) {
      await client.query(
        `INSERT INTO visitors (visitor_id, country_code, country, city, ip, first_seen_at, last_signal_at, last_activity, data, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
         ON CONFLICT (visitor_id) DO UPDATE SET country_code=$2, country=$3, city=$4, ip=$5,
           last_signal_at=$7, last_activity=$8, data=$9, updated_at=now()`,
        [v.visitorId, v.geo.country_code, v.geo.country, v.geo.city, v.ips.join(', '), v.firstSeenAt, v.lastSignalAt, v.lastActivity, JSON.stringify(v)]
      );
    }
    for (let i = 0; i < events.length; i += 500) {
      const chunk = events.slice(i, i + 500);
      const values: unknown[] = [];
      const rows = chunk.map(({ visitorId, event }, j) => {
        values.push(visitorId, event.tabId, event.at, event.text);
        return `($${j * 4 + 1},$${j * 4 + 2},$${j * 4 + 3},$${j * 4 + 4})`;
      });
      await client.query(`INSERT INTO visitor_events (visitor_id, tab_id, at, text) VALUES ${rows.join(',')}`, values);
    }
    for (const e of emails) {
      await client.query('INSERT INTO visitor_emails (kind, sent_at, subject, visitor_count, ok) VALUES ($1,$2,$3,$4,$5)', [
        e.kind,
        e.sent_at,
        e.subject,
        e.visitor_count,
        e.ok,
      ]);
    }
    for (const { entry, details } of access) {
      await client.query('INSERT INTO admin_access (at, kind, ip, location, user_agent, view, details) VALUES ($1,$2,$3,$4,$5,$6,$7)', [
        entry.at,
        entry.kind,
        entry.ip,
        entry.location,
        entry.user_agent,
        entry.view || null,
        JSON.stringify(details ?? null),
      ]);
    }
    if (state) {
      for (const [key, value] of Object.entries(state)) {
        await client.query('INSERT INTO visitor_state (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2', [
          key,
          JSON.stringify(value),
        ]);
      }
    }
    await client.query('COMMIT');

    // Remove what was written (newer updates queued meanwhile stay).
    visitors.forEach(v => {
      if (queue.visitors.get(v.visitorId) === v) queue.visitors.delete(v.visitorId);
    });
    queue.events.splice(0, events.length);
    queue.emails.splice(0, emails.length);
    queue.access.splice(0, access.length);
    if (queue.state === state) queue.state = null;
    downUntil = 0;
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    markDown(err);
    console.warn('[VisitorDB] write failed, will retry:', lastError);
  } finally {
    client?.release();
  }
}

// ---------------------------------------------------------------------------
// Reads for the admin console
// ---------------------------------------------------------------------------
export async function listVisitors(opts: { hours: number; offset: number; limit: number; search: string }): Promise<{
  rows: VisitorRecord[];
  total: number;
}> {
  await ensureSchema();
  const since = new Date(Date.now() - opts.hours * 3600 * 1000).toISOString();
  const params: unknown[] = [since];
  let where = 'last_signal_at >= $1';
  if (opts.search) {
    params.push(`%${opts.search}%`);
    where += ` AND (ip ILIKE $2 OR country ILIKE $2 OR city ILIKE $2 OR country_code ILIKE $2 OR last_activity ILIKE $2 OR visitor_id ILIKE $2)`;
  }
  const p = getPool();
  const total = await p.query(`SELECT count(*)::int AS n FROM visitors WHERE ${where}`, params);
  params.push(Math.max(0, opts.offset), Math.min(100, Math.max(1, opts.limit)));
  const rows = await p.query(
    `SELECT data FROM visitors WHERE ${where} ORDER BY last_signal_at DESC OFFSET $${params.length - 1} LIMIT $${params.length}`,
    params
  );
  return { rows: rows.rows.map(r => r.data as VisitorRecord), total: total.rows[0].n };
}

export async function getVisitor(id: string): Promise<VisitorRecord | null> {
  await ensureSchema();
  const r = await getPool().query('SELECT data FROM visitors WHERE visitor_id = $1', [id]);
  return r.rows[0]?.data ?? null;
}

export async function visitorEvents(visitorId: string, limit = 2000): Promise<VisitorEvent[]> {
  await ensureSchema();
  const r = await getPool().query('SELECT tab_id, at, text FROM visitor_events WHERE visitor_id = $1 ORDER BY at DESC, id DESC LIMIT $2', [
    visitorId,
    limit,
  ]);
  return r.rows.reverse().map(x => ({ tabId: x.tab_id, at: new Date(x.at).toISOString(), text: x.text }));
}

export async function recentEmails(limit = 15): Promise<EmailLogEntry[]> {
  await ensureSchema();
  const r = await getPool().query('SELECT kind, sent_at, subject, visitor_count, ok FROM visitor_emails ORDER BY sent_at DESC LIMIT $1', [limit]);
  return r.rows.map(x => ({ ...x, sent_at: new Date(x.sent_at).toISOString() }));
}

export async function recentAccess(limit = 30): Promise<AccessLogEntry[]> {
  await ensureSchema();
  const r = await getPool().query('SELECT at, kind, ip, location, user_agent, view FROM admin_access ORDER BY at DESC LIMIT $1', [limit]);
  return r.rows.map(x => ({ ...x, at: new Date(x.at).toISOString() }));
}

export async function closeDb(): Promise<void> {
  await pool?.end().catch(() => {});
  pool = null;
  ready = null;
}
