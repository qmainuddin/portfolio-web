import { useEffect, useState } from 'react';
import { Globe2, RefreshCw, Search, ChevronDown, ChevronUp } from 'lucide-react';

interface VisitorItem {
  visitorId: string;
  location: string;
  countryCode: string;
  ip: string;
  isp: string | null;
  vpn?: { level: 'likely' | 'possible' | 'none' | 'unknown'; label: string; reasons: string[] };
  device: string;
  firstSeenAt: string;
  lastSignalAt: string;
  lastActivity: string;
  lastActivityAt: string;
  visits: number;
  tabsTotal: number;
  tabsOpen: number;
  tabStatuses: string[];
  loads: number;
  reloads: number;
  activeMs: number;
  idleMs: number;
  hiddenMs: number;
  visitSpanMs: number;
  clickedLinkedIn: boolean;
  clickedGitHub: boolean;
  clicks: number;
}

interface AccessLog {
  at: string;
  kind: string;
  ip: string;
  location: string;
  user_agent: string;
  view?: string;
}

interface EmailLog {
  kind: string;
  sent_at: string;
  subject: string;
  visitor_count: number;
  ok: boolean;
}

const RANGES = [
  { label: '24 hours', hours: 24 },
  { label: '7 days', hours: 168 },
  { label: '30 days', hours: 720 },
  { label: '1 year', hours: 8760 },
];

function dur(ms: number): string {
  const s = Math.round((ms || 0) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

function nz(iso: string): string {
  return new Date(iso).toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
}

function statusBadge(v: VisitorItem) {
  if (v.tabsOpen > 0) {
    const label = v.tabStatuses.includes('active') ? 'Active now' : v.tabStatuses.includes('idle') ? 'Open, idle' : 'Open in background';
    return <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-mono text-emerald-400">{label}</span>;
  }
  const lost = v.tabStatuses.includes('lost');
  return (
    <span className="rounded-full bg-slate-700/40 border border-slate-600 px-2 py-0.5 text-[10px] font-mono text-slate-300">
      {lost ? 'No signal' : 'Closed'}
    </span>
  );
}

export default function VisitorsPanel() {
  const [items, setItems] = useState<VisitorItem[]>([]);
  const [emails, setEmails] = useState<EmailLog[]>([]);
  const [access, setAccess] = useState<AccessLog[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [hours, setHours] = useState(168);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [storage, setStorage] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Record<string, string>>({});

  const load = async (offset = 0, append = false) => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ hours: String(hours), offset: String(offset), limit: '25' });
      if (search.trim()) params.set('search', search.trim());
      const res = await fetch(`/api/admin/visitors?${params}`);
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Failed');
      setItems(prev => (append ? [...prev, ...json.data] : json.data));
      setTotal(json.pagination.total);
      setHasMore(json.pagination.hasMore);
      setEmails(json.emails || []);
      setAccess(json.access || []);
      setStorage(json.storage);
    } catch (err: any) {
      setError(err.message || 'Could not load visitors');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load(0, false);
    const t = setInterval(() => load(0, false), 60000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hours]);

  const toggle = async (id: string) => {
    if (openId === id) return setOpenId(null);
    setOpenId(id);
    try {
      const res = await fetch(`/api/admin/visitors?id=${encodeURIComponent(id)}`);
      const json = await res.json();
      if (json.success) setDetail(d => ({ ...d, [id]: json.data.html }));
    } catch {}
  };

  return (
    <div className="rounded-2xl border border-slate-800 bg-[#0e1d16] p-6 space-y-5">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold text-white tracking-tight flex items-center gap-2">
            <Globe2 className="w-5 h-5 text-emerald-400" /> Overseas Visitors
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Everyone outside New Zealand: location, device, tabs, time active / idle / in background, pages, sections, scroll and clicks.
            Instant email on arrival, report every 4 hours. Storage: {storage || '...'}.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={hours}
            onChange={e => setHours(parseInt(e.target.value, 10))}
            className="rounded-lg border border-slate-700 bg-slate-900 py-1.5 px-2 text-xs text-white"
          >
            {RANGES.map(r => (
              <option key={r.hours} value={r.hours}>Last {r.label}</option>
            ))}
          </select>
          <div className="relative">
            <Search className="absolute left-2.5 top-2 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && load(0, false)}
              placeholder="IP, country, city... (Enter)"
              className="rounded-lg border border-slate-700 bg-slate-900 py-1.5 pl-8 pr-3 text-xs text-white placeholder-slate-500 outline-none focus:border-emerald-500 w-56"
            />
          </div>
          <button onClick={() => load(0, false)} className="p-2 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300" title="Refresh">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">{error}</div>}

      <div className="text-xs text-slate-400">{total} visitor{total === 1 ? '' : 's'} in this range</div>

      <div className="space-y-2">
        {items.map(v => (
          <div key={v.visitorId} className="rounded-xl border border-slate-800 bg-slate-900/50">
            <button onClick={() => toggle(v.visitorId)} className="w-full text-left p-4 flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-bold text-white">{v.location}</span>
                <span className="text-[10px] font-mono text-slate-400">{v.countryCode}</span>
                {statusBadge(v)}
                {v.vpn && (v.vpn.level === 'likely' || v.vpn.level === 'possible') && (
                  <span
                    title={v.vpn.reasons.join('\n')}
                    className={`rounded-full px-2 py-0.5 text-[10px] font-mono border ${v.vpn.level === 'likely' ? 'bg-rose-500/15 border-rose-500/30 text-rose-300' : 'bg-amber-500/15 border-amber-500/30 text-amber-300'}`}
                  >
                    {v.vpn.level === 'likely' ? 'VPN likely' : 'Possible VPN'}
                  </span>
                )}
                {v.clickedLinkedIn && <span className="rounded-full bg-sky-500/15 border border-sky-500/30 px-2 py-0.5 text-[10px] text-sky-300">LinkedIn</span>}
                {v.clickedGitHub && <span className="rounded-full bg-violet-500/15 border border-violet-500/30 px-2 py-0.5 text-[10px] text-violet-300">GitHub</span>}
                <span className="ml-auto text-slate-400">{openId === v.visitorId ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}</span>
              </div>
              <div className="text-[11px] font-mono text-slate-400">
                {v.ip} &middot; {v.isp || 'unknown network'} &middot; {v.device}
              </div>
              <div className="text-xs text-slate-300">
                First seen {nz(v.firstSeenAt)} NZT &middot; on site {dur(v.visitSpanMs)} (active {dur(v.activeMs)}, idle {dur(v.idleMs)}, background {dur(v.hiddenMs)}) &middot; {v.tabsTotal} tab{v.tabsTotal === 1 ? '' : 's'}, {v.loads} loads, {v.reloads} reloads, {v.clicks} clicks
                {v.visits > 1 ? ` · visit #${v.visits}` : ''}
              </div>
              <div className="text-xs text-slate-400">
                Last: {v.lastActivity} at {nz(v.lastActivityAt)} NZT
              </div>
            </button>
            {openId === v.visitorId && (
              <div className="px-4 pb-4">
                {detail[v.visitorId] ? (
                  // Server-rendered report; every value is HTML-escaped on the server.
                  <div className="rounded-lg bg-white p-3 overflow-x-auto" dangerouslySetInnerHTML={{ __html: detail[v.visitorId] }} />
                ) : (
                  <div className="text-xs text-slate-400">Loading full activity...</div>
                )}
              </div>
            )}
          </div>
        ))}
        {!loading && items.length === 0 && <div className="text-xs text-slate-500">No overseas visitors in this range yet.</div>}
      </div>

      {hasMore && (
        <button onClick={() => load(items.length, true)} className="rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 px-4 py-2 text-xs text-slate-200">
          Load more
        </button>
      )}

      {access.length > 0 && (
        <div>
          <h3 className="text-sm font-semibold text-white mb-2">Admin access &amp; VPN block log</h3>
          <ul className="space-y-1 text-[11px] font-mono text-slate-400">
            {access.map((a, i) => (
              <li key={i}>
                {nz(a.at)} &middot; <span className={a.kind === 'failed-attempt' || a.kind === 'vpn-blocked' ? 'text-rose-400' : 'text-emerald-400'}>{a.kind}</span> &middot; {a.ip} &middot; {a.location} &middot; {a.view || ''}
              </li>
            ))}
          </ul>
        </div>
      )}

      {emails.length > 0 && (
        <div>
          <h3 className="text-sm font-semibold text-white mb-2">Recent notification emails</h3>
          <ul className="space-y-1 text-[11px] font-mono text-slate-400">
            {emails.map((e, i) => (
              <li key={i}>
                {nz(e.sent_at)} &middot; {e.kind} &middot; {e.ok ? 'sent' : 'FAILED'} &middot; {e.subject}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
