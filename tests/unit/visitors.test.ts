import { describe, it, expect, beforeEach } from 'vitest';
import {
  ingest,
  resetStore,
  getStore,
  sweep,
  summarise,
  tabStatus,
  maybeSendDigest,
  classifyClick,
  isOverseas,
  renderVisitorBlock,
  assessVpn,
  REPORT_INTERVAL_MS,
  type TrackPayload,
  type Mailer,
} from '@/lib/visitors';
import type { GeoLocationInfo } from '@/lib/traffic';

const AU: GeoLocationInfo = { place: 'Sydney', city: 'Sydney', region: 'NSW', country: 'Australia', country_code: 'AU', isp: 'Telstra', timezone: 'Australia/Sydney' };
const NZ: GeoLocationInfo = { place: 'Christchurch', city: 'Christchurch', region: 'Canterbury', country: 'New Zealand', country_code: 'NZ' };
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

function mailer() {
  const sent: { subject: string; html: string }[] = [];
  const m: Mailer = { send: async (subject, html) => (sent.push({ subject, html }), true) };
  return { m, sent };
}

function payload(t0: number, over: Partial<TrackPayload> = {}): TrackPayload {
  return {
    v: 'visitor-aaaa-1111',
    t: 'tab-aaaa-1111',
    l: 'load-aaaa-1111',
    now: t0,
    events: [{ type: 'load', at: t0, path: '/', title: 'Home', navType: 'navigate' }],
    state: { mode: 'active', activeMs: 0, idleMs: 0, hiddenMs: 0, maxScroll: 10, lastInteractionAt: t0, path: '/' },
    meta: { timezone: 'Australia/Sydney', language: 'en-AU', screen: '1920x1080' },
    ...over,
  };
}

describe('overseas visitor tracking', () => {
  const T0 = Date.parse('2026-12-19T00:00:00Z');
  beforeEach(() => {
    resetStore(new Date(T0));
  });

  it('ignores NZ visitors and bots', async () => {
    const { m, sent } = mailer();
    expect((await ingest(payload(T0), { ip: '1.1.1.1', userAgent: UA, geo: NZ, now: new Date(T0), mailer: m })).tracked).toBe(false);
    expect((await ingest(payload(T0), { ip: '1.1.1.1', userAgent: 'Googlebot/2.1', geo: AU, now: new Date(T0), mailer: m })).tracked).toBe(false);
    expect(sent).toHaveLength(0);
    expect(isOverseas(AU)).toBe(true);
    expect(isOverseas(NZ)).toBe(false);
  });

  it('emails immediately on a new overseas visitor, only once per visit', async () => {
    const { m, sent } = mailer();
    const r = await ingest(payload(T0), { ip: '9.9.9.9', userAgent: UA, geo: AU, now: new Date(T0), mailer: m });
    expect(r.alerted).toBe(true);
    expect(sent[0].subject).toContain('Sydney');
    expect(sent[0].html).toContain('9.9.9.9');
    await ingest(payload(T0 + 30000, { events: [] }), { ip: '9.9.9.9', userAgent: UA, geo: AU, now: new Date(T0 + 30000), mailer: m });
    expect(sent).toHaveLength(1);
  });

  it('counts tabs, reloads, clicks and detects tab close', async () => {
    const { m } = mailer();
    const ctx = (t: number) => ({ ip: '9.9.9.9', userAgent: UA, geo: AU, now: new Date(t), mailer: m });
    await ingest(payload(T0), ctx(T0));
    await ingest(payload(T0 + 5000, { l: 'load-aaaa-2222', events: [{ type: 'load', at: T0 + 5000, path: '/', navType: 'reload' }] }), ctx(T0 + 5000));
    await ingest(
      payload(T0 + 6000, {
        t: 'tab-bbbb-2222',
        l: 'load-bbbb-3333',
        events: [
          { type: 'load', at: T0 + 6000, path: '/', navType: 'navigate' },
          { type: 'click', at: T0 + 7000, href: 'https://linkedin.com/in/mainuddintalukdar', label: 'LinkedIn' },
          { type: 'click', at: T0 + 8000, href: 'https://github.com/qmainuddin', label: 'GitHub' },
          { type: 'section', at: T0 + 9000, id: 'production-ai' },
          { type: 'pagehide', at: T0 + 10000, persisted: false },
        ],
        state: { mode: 'background', activeMs: 4000, idleMs: 0, hiddenMs: 0, maxScroll: 80, lastInteractionAt: T0 + 9000, path: '/' },
      }),
      ctx(T0 + 10000)
    );
    sweep(new Date(T0 + 60000));
    const v = getStore().visitors['visitor-aaaa-1111'];
    const s = summarise(v, new Date(T0 + 60000));
    expect(s.tabsTotal).toBe(2);
    expect(s.reloads).toBe(1);
    expect(s.loads).toBe(3);
    expect(s.maxScroll).toBe(80);
    expect(v.clicks.map(c => c.kind)).toEqual(['LinkedIn', 'GitHub']);
    expect(tabStatus(v.tabs['tab-bbbb-2222'], new Date(T0 + 60000))).toBe('closed');
    expect(tabStatus(v.tabs['tab-aaaa-1111'], new Date(T0 + 60000))).toBe('active');
    expect(tabStatus(v.tabs['tab-aaaa-1111'], new Date(T0 + 10 * 60000))).toBe('lost');
    const html = renderVisitorBlock(v, new Date(T0 + 60000));
    expect(html).toContain('LinkedIn: <b>yes</b>');
    expect(html).toContain('CLOSED');
  });

  it('a reload (pagehide then new load in the same tab) is not a close', async () => {
    const { m } = mailer();
    const ctx = (t: number) => ({ ip: '9.9.9.9', userAgent: UA, geo: AU, now: new Date(t), mailer: m });
    await ingest(payload(T0, { events: [{ type: 'load', at: T0, path: '/' }, { type: 'pagehide', at: T0 + 1000 }] }), ctx(T0 + 1000));
    await ingest(payload(T0 + 2000, { l: 'load-aaaa-9999', events: [{ type: 'load', at: T0 + 2000, path: '/', navType: 'reload' }] }), ctx(T0 + 2000));
    sweep(new Date(T0 + 60000));
    const v = getStore().visitors['visitor-aaaa-1111'];
    expect(v.tabs['tab-aaaa-1111'].closedAt).toBeUndefined();
  });

  it('sends a 4-hourly digest that includes activity from before the window', async () => {
    const { m, sent } = mailer();
    await ingest(payload(T0), { ip: '9.9.9.9', userAgent: UA, geo: AU, now: new Date(T0), mailer: m });
    expect(await maybeSendDigest(m, new Date(T0 + 60000))).toBe('not-due');
    // keeps beating for 5 hours
    const later = T0 + REPORT_INTERVAL_MS + 3600000;
    await ingest(
      payload(later, { events: [], state: { mode: 'idle', activeMs: 600000, idleMs: 17000000, hiddenMs: 0, maxScroll: 50, lastInteractionAt: T0 + 600000, path: '/' } }),
      { ip: '9.9.9.9', userAgent: UA, geo: AU, now: new Date(later), mailer: m }
    );
    expect(await maybeSendDigest(m, new Date(later))).toBe('sent');
    const digest = sent[sent.length - 1];
    expect(digest.subject).toContain('1 visitor');
    expect(digest.html).toContain('OPEN, IDLE');
    expect(digest.html).toContain('5h 0m'); // whole visit span, beyond the 4h window
  });

  it('escapes visitor-controlled text in emails', async () => {
    const { m, sent } = mailer();
    await ingest(
      payload(T0, { events: [{ type: 'load', at: T0, path: '/<script>x</script>', title: '<img onerror=1>' }] }),
      { ip: '9.9.9.9', userAgent: UA, geo: AU, now: new Date(T0), mailer: m }
    );
    expect(sent[0].html).not.toContain('<script>x');
    expect(sent[0].html).not.toContain('<img onerror');
  });

  it('classifies clicks', () => {
    expect(classifyClick('https://www.linkedin.com/in/x', '').kind).toBe('LinkedIn');
    expect(classifyClick('https://tradiepulse.mainuddintalukdar.cloud', 'Live').kind).toBe('Project: TradiePulse');
    expect(classifyClick(undefined, 'Unlock Resume PDF').kind).toBe('Button');
    expect(classifyClick('https://example.org/a', 'x').kind).toBe('External: example.org');
  });
});

describe('VPN detection', () => {
  const at = new Date('2026-12-19T00:00:00Z');
  const base: GeoLocationInfo = { place: 'Ashburn', city: 'Ashburn', region: 'Virginia', country: 'United States', country_code: 'US', timezone: 'America/New_York' };

  it('flags IPs listed as VPN / proxy', () => {
    expect(assessVpn({ ...base, proxy: true }, 'America/New_York', at).level).toBe('likely');
  });

  it('flags a browser clock that does not match the IP location', () => {
    const r = assessVpn({ ...base, proxy: false, hosting: false }, 'Asia/Dhaka', at);
    expect(r.level).toBe('likely');
    expect(r.reasons.join(' ')).toContain('Asia/Dhaka');
  });

  it('treats a data-centre IP alone as a possible VPN', () => {
    expect(assessVpn({ ...base, proxy: false, hosting: true, isp: 'DigitalOcean' }, 'America/New_York', at).level).toBe('possible');
  });

  it('reports no VPN signs when flags are clear and clocks match (same offset, different zone name)', () => {
    expect(assessVpn({ ...base, proxy: false, hosting: false }, 'America/Toronto', at).level).toBe('none');
  });

  it('shows the VPN verdict in the arrival email subject and body', async () => {
    resetStore(at);
    const sent: { subject: string; html: string }[] = [];
    await ingest(
      {
        v: 'visitor-vpn-0001', t: 'tab-vpn-0001', l: 'load-vpn-0001', now: at.getTime(),
        events: [{ type: 'load', at: at.getTime(), path: '/' }],
        state: { mode: 'active', activeMs: 0, idleMs: 0, hiddenMs: 0, maxScroll: 0, lastInteractionAt: at.getTime(), path: '/' },
        meta: { timezone: 'Asia/Dhaka' },
      },
      { ip: '8.8.8.8', userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0', geo: { ...base, proxy: true, hosting: true }, now: at, mailer: { send: async (subject, html) => (sent.push({ subject, html }), true) } }
    );
    expect(sent[0].subject).toContain('[VPN likely]');
    expect(sent[0].html).toContain('Likely using a VPN');
    expect(sent[0].html).toContain('not necessarily where the person is');
  });
});
