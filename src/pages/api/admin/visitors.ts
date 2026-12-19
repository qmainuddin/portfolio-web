import type { APIRoute } from 'astro';
import { verifyAdminSession } from '@/lib/auth';
import { dbHealthy, dbStatus, listVisitors, visitorEvents } from '@/lib/visitor-db';
import { getStore, initStore, renderVisitorBlock, summarise, describeUserAgent, type VisitorRecord } from '@/lib/visitors';

export const prerender = false;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

function toItem(v: VisitorRecord, now: Date) {
  const s = summarise(v, now);
  return {
    visitorId: v.visitorId,
    location: s.location,
    countryCode: v.geo.country_code,
    ip: v.ips.join(', '),
    isp: v.geo.isp || null,
    device: describeUserAgent(v.userAgent),
    firstSeenAt: v.firstSeenAt,
    lastSignalAt: v.lastSignalAt,
    lastActivity: v.lastActivity,
    lastActivityAt: v.lastActivityAt,
    visits: v.visits,
    tabsTotal: s.tabsTotal,
    tabsOpen: s.tabsOpen,
    tabStatuses: s.tabs.map(t => t.status),
    loads: s.loads,
    reloads: s.reloads,
    activeMs: s.activeMs,
    idleMs: s.idleMs,
    hiddenMs: s.hiddenMs,
    visitSpanMs: s.visitSpanMs,
    clickedLinkedIn: v.clicks.some(c => c.kind === 'LinkedIn'),
    clickedGitHub: v.clicks.some(c => c.kind === 'GitHub'),
    clicks: v.clicks.length,
  };
}

export const GET: APIRoute = async ({ request }) => {
  if (!verifyAdminSession(request).authenticated) {
    return json({ success: false, error: 'Unauthorized. Please log in.' }, 401);
  }
  try {
    const url = new URL(request.url);
    const now = new Date();
    const id = url.searchParams.get('id');
    const hours = Math.min(24 * 365, Math.max(1, parseInt(url.searchParams.get('hours') || '168', 10) || 168));
    const offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10) || 0);
    const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') || '25', 10) || 25));
    const search = (url.searchParams.get('search') || '').trim().slice(0, 100);

    await initStore(now).catch(() => {});
    const live = getStore(now).visitors;

    const store = getStore(now);

    if (id) {
      let v: VisitorRecord | undefined = live[id];
      if (!v && dbHealthy()) {
        const r = await listVisitors({ hours: 24 * 3650, offset: 0, limit: 1, search: id }).catch(() => null);
        v = r?.rows.find(x => x.visitorId === id);
      }
      if (!v) return json({ success: false, error: 'Visitor not found' }, 404);
      let events = v.events;
      if (dbHealthy()) {
        const full = await visitorEvents(id).catch(() => null);
        if (full && full.length >= events.length) events = full;
      }
      return json({
        success: true,
        data: { ...toItem(v, now), html: renderVisitorBlock({ ...v, events }, now, { sinceIso: v.firstSeenAt, maxEvents: 2000 }) },
      });
    }

    let rows: VisitorRecord[] | null = null;
    let total = 0;
    let source = 'server';
    // The server keeps the last 30 days; older ranges come from Supabase.
    if (hours > 720 && dbHealthy()) {
      const r = await listVisitors({ hours, offset, limit, search }).catch(() => null);
      if (r) {
        rows = r.rows.map(v => live[v.visitorId] || v);
        total = r.total;
        source = 'supabase';
      }
    }
    if (!rows) {
      const cutoff = new Date(now.getTime() - hours * 3600 * 1000).toISOString();
      const q = search.toLowerCase();
      const all = Object.values(live)
        .filter(v => v.lastSignalAt >= cutoff)
        .filter(v => !q || [v.ips.join(' '), v.geo.country, v.geo.city, v.geo.country_code, v.lastActivity, v.visitorId].join(' ').toLowerCase().includes(q))
        .sort((a, b) => (a.lastSignalAt < b.lastSignalAt ? 1 : -1));
      total = all.length;
      rows = all.slice(offset, offset + limit);
    }

    return json({
      success: true,
      storage: dbStatus(),
      source,
      data: rows.map(v => toItem(v, now)),
      emails: (store.emailLog || []).slice(0, 15),
      access: (store.accessLog || []).slice(0, 30),
      pagination: { total, offset, limit, hours, hasMore: offset + rows.length < total },
    });
  } catch (err) {
    console.error('[Admin Visitors] failed:', err);
    return json({ success: false, error: 'Could not load visitors' }, 500);
  }
};
