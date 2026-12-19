/**
 * Supabase storage for overseas visitor logs and admin access logs.
 *
 * The working copy always lives in memory + data/visitors.json (Docker volume), so the
 * site keeps working if Supabase is down or paused. Every change is also copied to
 * Supabase (tables in src/lib/db-schema.sql) as the permanent record. Writes that fail
 * are kept in a bounded queue and retried.
 */
import { getSupabaseClient } from './supabase';
import type { VisitorRecord, VisitorEvent } from './visitors';

const RETRY_LIMIT = 5000;
let downUntil = 0;
let lastError = '';

export function dbEnabled(): boolean {
  if (process.env.VITEST || process.env.NODE_ENV === 'test') return false;
  return !!getSupabaseClient();
}

/** True when Supabase is configured and the last call did not fail in the past 5 minutes. */
export function dbHealthy(): boolean {
  return dbEnabled() && Date.now() >= downUntil;
}

export function dbStatus(): string {
  if (!dbEnabled()) return 'server file (Supabase not configured)';
  if (!dbHealthy()) return `server file; Supabase unreachable (${lastError || 'error'}), retrying`;
  return 'Supabase + server file';
}

function fail(err: unknown): never {
  lastError = (err as any)?.message || String(err);
  downUntil = Date.now() + 5 * 60 * 1000;
  throw err instanceof Error ? err : new Error(lastError);
}

function check<T>(res: { data: T; error: any }): T {
  if (res.error) fail(res.error);
  downUntil = 0;
  return res.data;
}

interface Pending {
  visitors: Map<string, VisitorRecord>;
  events: { visitorId: string; event: VisitorEvent }[];
  emails: { kind: string; subject: string; visitor_count: number; ok: boolean; sent_at: string }[];
  access: Record<string, unknown>[];
}
const pending: Pending = { visitors: new Map(), events: [], emails: [], access: [] };
let flushing = false;

export function queueVisitors(visitors: VisitorRecord[], events: { visitorId: string; event: VisitorEvent }[]): void {
  if (!dbEnabled()) return;
  for (const v of visitors) pending.visitors.set(v.visitorId, v);
  pending.events.push(...events);
  if (pending.events.length > RETRY_LIMIT) pending.events.splice(0, pending.events.length - RETRY_LIMIT);
  void flush();
}

export async function flush(): Promise<void> {
  if (flushing || !dbHealthy()) return;
  const sb = getSupabaseClient();
  if (!sb) return;
  flushing = true;
  try {
    if (pending.visitors.size) {
      const batch = [...pending.visitors.values()];
      check(
        await sb.from('visitors').upsert(
          batch.map(v => ({
            visitor_id: v.visitorId,
            country_code: v.geo.country_code,
            country: v.geo.country,
            city: v.geo.city,
            ip: v.ips.join(', '),
            first_seen_at: v.firstSeenAt,
            last_signal_at: v.lastSignalAt,
            last_activity: v.lastActivity,
            data: v,
            updated_at: new Date().toISOString(),
          })),
          { onConflict: 'visitor_id' }
        )
      );
      batch.forEach(v => {
        if (pending.visitors.get(v.visitorId) === v) pending.visitors.delete(v.visitorId);
      });
    }
    while (pending.events.length) {
      const chunk = pending.events.slice(0, 500);
      check(
        await sb.from('visitor_events').insert(
          chunk.map(({ visitorId, event }) => ({ visitor_id: visitorId, tab_id: event.tabId, at: event.at, text: event.text }))
        )
      );
      pending.events.splice(0, chunk.length);
    }
    if (pending.emails.length) {
      const chunk = pending.emails.slice();
      check(await sb.from('visitor_emails').insert(chunk));
      pending.emails.splice(0, chunk.length);
    }
    if (pending.access.length) {
      const chunk = pending.access.slice();
      check(await sb.from('admin_access').insert(chunk));
      pending.access.splice(0, chunk.length);
    }
  } catch (err) {
    console.warn('[VisitorDB] Supabase write failed; kept for retry:', lastError);
  } finally {
    flushing = false;
  }
}

export async function logEmail(kind: string, subject: string, visitorCount: number, ok: boolean): Promise<void> {
  if (!dbEnabled()) return;
  pending.emails.push({ kind, subject, visitor_count: visitorCount, ok, sent_at: new Date().toISOString() });
  if (pending.emails.length > 500) pending.emails.shift();
  void flush();
}

export async function logAdminAccess(kind: string, ip: string, location: string, userAgent: string, details: unknown): Promise<void> {
  if (!dbEnabled()) return;
  pending.access.push({ at: new Date().toISOString(), kind, ip, location, user_agent: userAgent, details });
  if (pending.access.length > 1000) pending.access.shift();
  void flush();
}

/** Older history beyond what the server keeps in memory (30 days). */
export async function listVisitors(opts: { hours: number; offset: number; limit: number; search: string }): Promise<{
  rows: VisitorRecord[];
  total: number;
}> {
  const sb = getSupabaseClient();
  if (!sb || !dbHealthy()) throw new Error('Supabase unavailable');
  const since = new Date(Date.now() - opts.hours * 3600 * 1000).toISOString();
  let q = sb
    .from('visitors')
    .select('data', { count: 'exact' })
    .gte('last_signal_at', since)
    .order('last_signal_at', { ascending: false })
    .range(opts.offset, opts.offset + opts.limit - 1);
  if (opts.search) {
    const s = opts.search.replace(/[%,()]/g, ' ');
    q = q.or(`ip.ilike.%${s}%,country.ilike.%${s}%,city.ilike.%${s}%,country_code.ilike.%${s}%,last_activity.ilike.%${s}%,visitor_id.eq.${s}`);
  }
  const res = await q;
  const data = check(res as any) as { data: VisitorRecord }[];
  return { rows: (data || []).map(r => r.data), total: res.count ?? data.length };
}

export async function visitorEvents(visitorId: string, limit = 2000): Promise<VisitorEvent[]> {
  const sb = getSupabaseClient();
  if (!sb || !dbHealthy()) throw new Error('Supabase unavailable');
  const data = check(
    (await sb.from('visitor_events').select('tab_id, at, text').eq('visitor_id', visitorId).order('at', { ascending: false }).limit(limit)) as any
  ) as { tab_id: string; at: string; text: string }[];
  return data.reverse().map(x => ({ tabId: x.tab_id, at: new Date(x.at).toISOString(), text: x.text }));
}

export async function recentEmails(limit = 20): Promise<{ kind: string; sent_at: string; subject: string; visitor_count: number; ok: boolean }[]> {
  const sb = getSupabaseClient();
  if (!sb || !dbHealthy()) return [];
  const res = await sb.from('visitor_emails').select('kind, sent_at, subject, visitor_count, ok').order('sent_at', { ascending: false }).limit(limit);
  return res.error ? [] : (res.data as any[]);
}

export async function recentAccess(limit = 30): Promise<{ at: string; kind: string; ip: string; location: string; user_agent: string }[]> {
  const sb = getSupabaseClient();
  if (!sb || !dbHealthy()) return [];
  const res = await sb.from('admin_access').select('at, kind, ip, location, user_agent').order('at', { ascending: false }).limit(limit);
  return res.error ? [] : (res.data as any[]);
}
