/**
 * Overseas visitor tracking.
 *
 * The browser script (src/scripts/visitor-tracker.ts) posts batches of events to /api/track.
 * This module keeps per-visitor state (tabs, page loads, time active / idle / in background,
 * scroll depth, sections viewed, clicks), emails the owner immediately when a visitor from
 * outside New Zealand arrives, and sends a digest every 4 hours of every overseas visitor
 * with activity in that window, until their tabs are closed.
 *
 * The last 30 days live in memory for fast updates; everything is stored in Postgres (visitor-db.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { GeoLocationInfo } from './traffic';
import { dbEnabled, loadRecent, countVisitors, queueWrite, flush } from './visitor-db';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------
export const REPORT_INTERVAL_MS = 4 * 60 * 60 * 1000; // digest every 4 hours
export const NEW_VISIT_GAP_MS = 12 * 60 * 60 * 1000; // a return after 12h silence is a new visit (new alert)
export const CLOSE_CONFIRM_MS = 30 * 1000; // pagehide with no new load in this tab within 30s = closed
export const LOST_VISIBLE_MS = 3 * 60 * 1000; // visible tabs beat every 30s
export const LOST_BACKGROUND_MS = 20 * 60 * 1000; // browsers throttle/freeze background tabs
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_ALERTS_PER_HOUR = 30;
const MAX_EVENTS = 250;
const MAX_CLICKS = 100;
const MAX_VISITORS = 5000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type TabMode = 'active' | 'idle' | 'background';
export type TabStatus = TabMode | 'closed' | 'lost';

export interface ClientEvent {
  type: string;
  at: number; // client epoch ms
  path?: string;
  title?: string;
  navType?: string;
  pct?: number;
  id?: string;
  href?: string;
  label?: string;
  persisted?: boolean;
}

export interface ClientState {
  mode: TabMode;
  activeMs: number;
  idleMs: number;
  hiddenMs: number;
  maxScroll: number;
  lastInteractionAt: number;
  path: string;
  title?: string;
}

export interface ClientMeta {
  referrer?: string;
  screen?: string;
  viewport?: string;
  timezone?: string;
  language?: string;
  platform?: string;
  touch?: boolean;
}

export interface TrackPayload {
  v: string; // visitor id (localStorage)
  t: string; // tab id (sessionStorage)
  l: string; // page-load id
  now: number; // client clock, for skew correction
  events: ClientEvent[];
  state: ClientState;
  meta?: ClientMeta;
}

export interface LoadRecord {
  loadId: string;
  tabId: string;
  path: string;
  title?: string;
  navType: string;
  startedAt: string;
  lastSignalAt: string;
  activeMs: number;
  idleMs: number;
  hiddenMs: number;
  maxScroll: number;
}

export interface TabRecord {
  tabId: string;
  openedAt: string;
  lastSignalAt: string;
  mode: TabMode;
  modeSince: string;
  lastInteractionAt: string;
  loads: number;
  reloads: number;
  paths: string[];
  pendingCloseAt?: string;
  closedAt?: string;
}

export interface VisitorEvent {
  at: string;
  tabId: string;
  text: string;
}

export interface ClickRecord {
  at: string;
  kind: string;
  label: string;
  href?: string;
}

export interface VisitorRecord {
  visitorId: string;
  firstSeenAt: string;
  visitStartedAt: string;
  visits: number;
  lastSignalAt: string;
  lastActivityAt: string;
  lastActivity: string;
  ips: string[];
  geo: GeoLocationInfo;
  userAgent: string;
  acceptLanguage?: string;
  meta: ClientMeta;
  tabs: Record<string, TabRecord>;
  loads: Record<string, LoadRecord>;
  pages: Record<string, number>;
  sections: Record<string, number>;
  scrollMilestones: number[];
  clicks: ClickRecord[];
  events: VisitorEvent[];
  alertedAt?: string;
}

export interface VisitorStore {
  visitors: Record<string, VisitorRecord>;
  lastReportAt: string;
  alertWindow: { hour: string; count: number };
  ipAlertedAt: Record<string, string>;
  suppressedAlerts: number;
}

export interface EmailLogEntry {
  kind: string;
  sent_at: string;
  subject: string;
  visitor_count: number;
  ok: boolean;
}

export interface AccessLogEntry {
  at: string;
  kind: string;
  ip: string;
  location: string;
  user_agent: string;
  view?: string;
}

export interface Mailer {
  send(subject: string, html: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Store and persistence
// ---------------------------------------------------------------------------
const isTest = () => !!process.env.VITEST || process.env.NODE_ENV === 'test';

function emptyStore(now: Date): VisitorStore {
  return {
    visitors: {},
    lastReportAt: now.toISOString(),
    alertWindow: { hour: '', count: 0 },
    ipAlertedAt: {},
    suppressedAlerts: 0,
  };
}

let store: VisitorStore | null = null;
let initPromise: Promise<void> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const dirtyIds = new Set<string>();
let pendingEvents: { visitorId: string; event: VisitorEvent }[] = [];

/** In-memory working set (call initStore first so it is loaded from the database). */
export function getStore(now = new Date()): VisitorStore {
  if (!store) store = emptyStore(now);
  return store;
}

/** Loads the last 30 days from Postgres once per process (retried on failure). */
export function initStore(now = new Date()): Promise<void> {
  getStore(now);
  if (!dbEnabled()) return Promise.resolve();
  if (!initPromise) {
    initPromise = (async () => {
      const s = getStore(now);
      await importLegacyFile();
      const { visitors, state } = await loadRecent(new Date(now.getTime() - RETENTION_MS).toISOString());
      for (const v of visitors) if (!s.visitors[v.visitorId]) s.visitors[v.visitorId] = v;
      if (typeof state.lastReportAt === 'string') s.lastReportAt = state.lastReportAt;
      if (state.alertWindow && typeof state.alertWindow === 'object') s.alertWindow = state.alertWindow as VisitorStore['alertWindow'];
      if (state.ipAlertedAt && typeof state.ipAlertedAt === 'object') s.ipAlertedAt = state.ipAlertedAt as Record<string, string>;
      if (typeof state.suppressedAlerts === 'number') s.suppressedAlerts = state.suppressedAlerts;
    })().catch(err => {
      initPromise = null;
      console.warn('[Visitors] Could not load from database:', (err as Error).message);
      throw err;
    });
  }
  return initPromise;
}

/** One-time move of logs written by the earlier file-based version into the database. */
async function importLegacyFile(): Promise<void> {
  const file = path.join(process.env.VISITOR_DATA_DIR || path.resolve(process.cwd(), 'data'), 'visitors.json');
  if (!fs.existsSync(file)) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<VisitorStore> & {
      emailLog?: EmailLogEntry[];
      accessLog?: AccessLogEntry[];
    };
    if ((await countVisitors()) === 0 && parsed.visitors) {
      const visitors = Object.values(parsed.visitors);
      queueWrite({
        visitors,
        events: visitors.flatMap(v => v.events.map(event => ({ visitorId: v.visitorId, event }))),
        state: { lastReportAt: parsed.lastReportAt, alertWindow: parsed.alertWindow, ipAlertedAt: parsed.ipAlertedAt, suppressedAlerts: parsed.suppressedAlerts || 0 },
      });
      (parsed.emailLog || []).forEach(email => queueWrite({ email }));
      (parsed.accessLog || []).forEach(entry => queueWrite({ access: { entry, details: null } }));
      await flush();
    }
    fs.renameSync(file, `${file}.imported`);
    console.info('[Visitors] Imported data/visitors.json into the database');
  } catch (err) {
    console.warn('[Visitors] Legacy import skipped:', (err as Error).message);
  }
}

export function logEmail(kind: string, subject: string, visitorCount: number, ok: boolean): void {
  queueWrite({ email: { kind, subject, visitor_count: visitorCount, ok, sent_at: new Date().toISOString() } });
}

export function logAccess(entry: Omit<AccessLogEntry, 'at'>, details: unknown): void {
  queueWrite({ access: { entry: { at: new Date().toISOString(), ...entry }, details } });
}

export function resetStore(now = new Date()): VisitorStore {
  store = emptyStore(now);
  dirtyIds.clear();
  pendingEvents = [];
  return store;
}

function markDirty(visitorId: string): void {
  dirtyIds.add(visitorId);
  scheduleSave();
}

function scheduleSave(): void {
  if (isTest() || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void saveNow();
  }, 3000);
}

/** Hands changed visitors, new events and report state to the database writer. */
export async function saveNow(): Promise<void> {
  if (isTest() || !store) return;
  const ids = [...dirtyIds];
  const events = pendingEvents;
  dirtyIds.clear();
  pendingEvents = [];
  queueWrite({
    visitors: ids.map(id => store!.visitors[id]).filter(Boolean),
    events,
    state: {
      lastReportAt: store.lastReportAt,
      alertWindow: store.alertWindow,
      ipAlertedAt: store.ipAlertedAt,
      suppressedAlerts: store.suppressedAlerts,
    },
  });
  await flush();
}

// ---------------------------------------------------------------------------
// Classification helpers
// ---------------------------------------------------------------------------
const BOT_UA = /bot|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|embedly|python|curl|wget|httpclient|phantom|puppeteer|playwright|selenium/i;

export function isLikelyBot(userAgent: string): boolean {
  return !userAgent || BOT_UA.test(userAgent);
}

/** Outside New Zealand, or location could not be confirmed (local/private networks excluded). */
export function isOverseas(geo: GeoLocationInfo): boolean {
  const code = (geo.country_code || '').toUpperCase();
  return code !== 'NZ' && code !== 'LO';
}

export function excludedIps(): Set<string> {
  return new Set(
    (process.env.VISITOR_ALERT_EXCLUDE_IPS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  );
}

export function classifyClick(href: string | undefined, label: string | undefined): { kind: string; label: string } {
  const text = (label || '').trim().slice(0, 80);
  if (!href) return { kind: 'Button', label: text || 'button' };
  const h = href.toLowerCase();
  if (h.includes('linkedin.com')) return { kind: 'LinkedIn', label: text || 'LinkedIn profile' };
  if (h.includes('github.com')) return { kind: 'GitHub', label: text || href };
  if (h.includes('tradiepulse.')) return { kind: 'Project: TradiePulse', label: text || href };
  if (h.includes('mathquest.')) return { kind: 'Project: MathQuest', label: text || href };
  if (h.includes('blog.')) return { kind: 'Blog', label: text || href };
  if (h.includes('ieeexplore')) return { kind: 'IEEE paper', label: text || href };
  if (h.startsWith('mailto:')) return { kind: 'Email link', label: text || href };
  if (h.includes('#')) {
    try {
      const u = new URL(href);
      if (u.hostname.endsWith('mainuddintalukdar.cloud') || u.hostname === 'localhost') {
        return { kind: 'In-page link', label: `${text || ''} (${u.hash || u.pathname})`.trim() };
      }
    } catch {}
  }
  try {
    const u = new URL(href);
    if (!u.hostname.endsWith('mainuddintalukdar.cloud') && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') {
      return { kind: `External: ${u.hostname}`, label: text || href };
    }
    return { kind: 'Site link', label: text || u.pathname };
  } catch {
    return { kind: 'Link', label: text || href };
  }
}

export function describeUserAgent(ua: string): string {
  const browser =
    /Edg\//.test(ua) ? 'Edge' :
    /OPR\//.test(ua) ? 'Opera' :
    /SamsungBrowser/.test(ua) ? 'Samsung Internet' :
    /Firefox\//.test(ua) ? 'Firefox' :
    /CriOS|Chrome\//.test(ua) ? 'Chrome' :
    /Safari\//.test(ua) ? 'Safari' : 'Unknown browser';
  const os =
    /iPhone/.test(ua) ? 'iPhone' :
    /iPad/.test(ua) ? 'iPad' :
    /Android/.test(ua) ? 'Android' :
    /Windows NT/.test(ua) ? 'Windows' :
    /Mac OS X|Macintosh/.test(ua) ? 'macOS' :
    /CrOS/.test(ua) ? 'ChromeOS' :
    /Linux/.test(ua) ? 'Linux' : 'Unknown OS';
  const mobile = /Mobi|iPhone|Android/.test(ua) ? 'mobile' : 'desktop';
  return `${browser} on ${os} (${mobile})`;
}

// ---------------------------------------------------------------------------
// VPN / proxy detection
// ---------------------------------------------------------------------------
export interface VpnAssessment {
  level: 'likely' | 'possible' | 'none' | 'unknown';
  label: string;
  reasons: string[];
}

/** UTC offset in minutes for an IANA zone at a given moment, or null if unknown. */
export function utcOffsetMinutes(timeZone: string | undefined, at = new Date()): number | null {
  if (!timeZone) return null;
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' })
      .formatToParts(at)
      .find(p => p.type === 'timeZoneName')?.value;
    if (!name) return null;
    if (name === 'GMT' || name === 'UTC') return 0;
    const m = name.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
    if (!m) return null;
    const mins = parseInt(m[2], 10) * 60 + (m[3] ? parseInt(m[3], 10) : 0);
    return m[1] === '-' ? -mins : mins;
  } catch {
    return null;
  }
}

/**
 * Combines the IP reputation flags (ip-api: proxy / hosting) with a browser-vs-IP timezone check.
 * No method is certain: good VPNs use residential IPs, and travellers can have mismatched clocks.
 */
export function assessVpn(geo: GeoLocationInfo, browserTimeZone?: string, at = new Date()): VpnAssessment {
  const reasons: string[] = [];
  let strong = 0;
  let weak = 0;
  if (geo.proxy) {
    reasons.push('IP is listed as a VPN, proxy or Tor exit');
    strong++;
  }
  if (geo.hosting) {
    reasons.push(`IP belongs to a hosting / data-centre network${geo.isp ? ` (${geo.isp})` : ''}, where most VPN servers run`);
    weak++;
  }
  const ipOff = utcOffsetMinutes(geo.timezone, at);
  const brOff = utcOffsetMinutes(browserTimeZone, at);
  if (ipOff !== null && brOff !== null && ipOff !== brOff) {
    const fmt = (m: number) => `UTC${m >= 0 ? '+' : '-'}${Math.floor(Math.abs(m) / 60)}${Math.abs(m) % 60 ? ':' + String(Math.abs(m) % 60).padStart(2, '0') : ''}`;
    reasons.push(`Browser clock is set to ${browserTimeZone} (${fmt(brOff)}) but the IP is in ${geo.timezone} (${fmt(ipOff)}), so the person is probably somewhere else`);
    strong++;
  }
  if (geo.mobile) reasons.push('IP is on a mobile network (location can be less precise)');

  if (strong > 0) {
    return { level: 'likely', label: 'Likely using a VPN / proxy', reasons };
  }
  if (weak > 0) return { level: 'possible', label: 'Possibly using a VPN (data-centre IP)', reasons };
  if (geo.proxy === undefined && geo.hosting === undefined && brOff === null) {
    return { level: 'unknown', label: 'VPN check unavailable', reasons };
  }
  return { level: 'none', label: 'No VPN signs', reasons: reasons.length ? reasons : ['IP is not flagged and the browser clock matches the IP location'] };
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
export function tabStatus(tab: TabRecord, now: Date): TabStatus {
  if (tab.closedAt) return 'closed';
  if (tab.pendingCloseAt && now.getTime() - new Date(tab.pendingCloseAt).getTime() >= CLOSE_CONFIRM_MS) return 'closed';
  const silence = now.getTime() - new Date(tab.lastSignalAt).getTime();
  const limit = tab.mode === 'background' ? LOST_BACKGROUND_MS : LOST_VISIBLE_MS;
  if (silence > limit) return 'lost';
  return tab.mode;
}

/** Confirms pending closes (pagehide not followed by a new load) and prunes old visitors. */
export function sweep(now = new Date()): void {
  const s = getStore(now);
  const nowMs = now.getTime();
  let changed = false;
  for (const [id, v] of Object.entries(s.visitors)) {
    if (nowMs - new Date(v.lastSignalAt).getTime() > RETENTION_MS) {
      delete s.visitors[id]; // memory only; the database keeps the history
      continue;
    }
    for (const tab of Object.values(v.tabs)) {
      if (tab.pendingCloseAt && !tab.closedAt && nowMs - new Date(tab.pendingCloseAt).getTime() >= CLOSE_CONFIRM_MS) {
        tab.closedAt = tab.pendingCloseAt;
        delete tab.pendingCloseAt;
        pushEvent(v, tab.tabId, tab.closedAt, 'Closed the tab');
        dirtyIds.add(v.visitorId);
        changed = true;
      }
    }
  }
  for (const [ip, at] of Object.entries(s.ipAlertedAt)) {
    if (nowMs - new Date(at).getTime() > NEW_VISIT_GAP_MS) delete s.ipAlertedAt[ip];
  }
  if (changed) scheduleSave();
}

function pushEvent(v: VisitorRecord, tabId: string, at: string, text: string): void {
  const event = { at, tabId, text };
  v.events.push(event);
  pendingEvents.push({ visitorId: v.visitorId, event });
  if (v.events.length > MAX_EVENTS) v.events.splice(0, v.events.length - MAX_EVENTS);
}

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------
export interface IngestContext {
  ip: string;
  userAgent: string;
  acceptLanguage?: string | null;
  geo: GeoLocationInfo;
  now?: Date;
  mailer?: Mailer | null;
}

export interface IngestResult {
  tracked: boolean;
  alerted: boolean;
}

export async function ingest(payload: TrackPayload, ctx: IngestContext): Promise<IngestResult> {
  const now = ctx.now || new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  await initStore(now).catch(() => {});
  const s = getStore(now);

  if (isLikelyBot(ctx.userAgent) || excludedIps().has(ctx.ip) || !isOverseas(ctx.geo)) {
    return { tracked: false, alerted: false };
  }

  // Map client timestamps onto server time, never into the future.
  const skew = nowMs - (Number.isFinite(payload.now) ? payload.now : nowMs);
  const toIso = (clientMs: number) => new Date(Math.min(nowMs, (Number.isFinite(clientMs) ? clientMs : payload.now) + skew)).toISOString();

  let v = s.visitors[payload.v];
  let newVisit = false;
  if (!v) {
    if (Object.keys(s.visitors).length >= MAX_VISITORS) sweep(now);
    v = {
      visitorId: payload.v,
      firstSeenAt: nowIso,
      visitStartedAt: nowIso,
      visits: 1,
      lastSignalAt: nowIso,
      lastActivityAt: nowIso,
      lastActivity: 'Opened the site',
      ips: [],
      geo: ctx.geo,
      userAgent: ctx.userAgent,
      acceptLanguage: ctx.acceptLanguage || undefined,
      meta: {},
      tabs: {},
      loads: {},
      pages: {},
      sections: {},
      scrollMilestones: [],
      clicks: [],
      events: [],
    };
    s.visitors[payload.v] = v;
    newVisit = true;
  } else if (nowMs - new Date(v.lastSignalAt).getTime() > NEW_VISIT_GAP_MS) {
    v.visits += 1;
    v.visitStartedAt = nowIso;
    newVisit = true;
  }

  if (!v.ips.includes(ctx.ip)) v.ips.push(ctx.ip);
  v.geo = ctx.geo;
  v.userAgent = ctx.userAgent || v.userAgent;
  if (payload.meta) v.meta = { ...v.meta, ...payload.meta };
  v.lastSignalAt = nowIso;

  // Tab
  let tab = v.tabs[payload.t];
  if (!tab) {
    tab = {
      tabId: payload.t,
      openedAt: nowIso,
      lastSignalAt: nowIso,
      mode: payload.state.mode,
      modeSince: nowIso,
      lastInteractionAt: nowIso,
      loads: 0,
      reloads: 0,
      paths: [],
    };
    v.tabs[payload.t] = tab;
    pushEvent(v, tab.tabId, nowIso, `Opened a new tab (tab ${Object.keys(v.tabs).length})`);
  }
  tab.lastSignalAt = nowIso;
  if (tab.mode !== payload.state.mode) {
    tab.mode = payload.state.mode;
    tab.modeSince = nowIso;
  }
  if (payload.state.lastInteractionAt) {
    tab.lastInteractionAt = toIso(payload.state.lastInteractionAt);
  }

  // Page load
  let load = v.loads[payload.l];
  if (!load) {
    load = {
      loadId: payload.l,
      tabId: payload.t,
      path: payload.state.path,
      title: payload.state.title,
      navType: 'navigate',
      startedAt: nowIso,
      lastSignalAt: nowIso,
      activeMs: 0,
      idleMs: 0,
      hiddenMs: 0,
      maxScroll: 0,
    };
    v.loads[payload.l] = load;
  }
  load.lastSignalAt = nowIso;
  load.activeMs = Math.max(load.activeMs, payload.state.activeMs || 0);
  load.idleMs = Math.max(load.idleMs, payload.state.idleMs || 0);
  load.hiddenMs = Math.max(load.hiddenMs, payload.state.hiddenMs || 0);
  load.maxScroll = Math.max(load.maxScroll, payload.state.maxScroll || 0);

  // Events
  for (const e of payload.events) {
    const at = toIso(e.at);
    switch (e.type) {
      case 'load': {
        load.navType = e.navType || 'navigate';
        load.path = e.path || load.path;
        load.title = e.title || load.title;
        tab.loads += 1;
        delete tab.pendingCloseAt;
        delete tab.closedAt;
        const p = e.path || payload.state.path;
        v.pages[p] = (v.pages[p] || 0) + 1;
        if (!tab.paths.includes(p)) tab.paths.push(p);
        if (load.navType === 'reload') {
          tab.reloads += 1;
          pushEvent(v, tab.tabId, at, `Reloaded ${p}`);
        } else if (load.navType === 'back_forward') {
          pushEvent(v, tab.tabId, at, `Came back to ${p} (back/forward)`);
        } else {
          pushEvent(v, tab.tabId, at, `Opened ${p}${e.title ? ` "${e.title}"` : ''}`);
        }
        v.lastActivity = `Opened ${p}`;
        v.lastActivityAt = at;
        break;
      }
      case 'restore':
        delete tab.pendingCloseAt;
        delete tab.closedAt;
        pushEvent(v, tab.tabId, at, 'Returned to the page from browser history cache');
        break;
      case 'visible':
        pushEvent(v, tab.tabId, at, 'Switched back to this tab');
        v.lastActivity = 'Switched back to the tab';
        v.lastActivityAt = at;
        break;
      case 'hidden':
        pushEvent(v, tab.tabId, at, 'Switched away (tab in background or window minimised)');
        break;
      case 'idle':
        pushEvent(v, tab.tabId, at, 'Went idle (no mouse, keyboard, touch or scroll for 60s)');
        break;
      case 'active':
        pushEvent(v, tab.tabId, at, 'Active again');
        v.lastActivity = 'Interacted with the page';
        v.lastActivityAt = at;
        break;
      case 'scroll': {
        const pct = Math.max(0, Math.min(100, Math.round(e.pct || 0)));
        if (!v.scrollMilestones.includes(pct)) v.scrollMilestones.push(pct);
        pushEvent(v, tab.tabId, at, `Scrolled to ${pct}% of the page`);
        v.lastActivity = `Scrolled to ${pct}%`;
        v.lastActivityAt = at;
        break;
      }
      case 'section': {
        const id = (e.id || '').slice(0, 60);
        if (!id) break;
        v.sections[id] = (v.sections[id] || 0) + 1;
        pushEvent(v, tab.tabId, at, `Viewed section "${id}"`);
        v.lastActivity = `Viewed section "${id}"`;
        v.lastActivityAt = at;
        break;
      }
      case 'click': {
        const c = classifyClick(e.href, e.label);
        v.clicks.push({ at, kind: c.kind, label: c.label, href: e.href });
        if (v.clicks.length > MAX_CLICKS) v.clicks.splice(0, v.clicks.length - MAX_CLICKS);
        pushEvent(v, tab.tabId, at, `Clicked ${c.kind}: ${c.label}${e.href ? ` -> ${e.href}` : ''}`);
        v.lastActivity = `Clicked ${c.kind}: ${c.label}`;
        v.lastActivityAt = at;
        break;
      }
      case 'resume-form':
        pushEvent(v, tab.tabId, at, 'Opened the resume request form');
        v.lastActivity = 'Opened the resume request form';
        v.lastActivityAt = at;
        break;
      case 'pagehide':
        if (e.persisted) {
          pushEvent(v, tab.tabId, at, 'Left the page (kept in browser cache)');
        }
        tab.pendingCloseAt = at;
        break;
    }
  }

  // Alert on a new overseas visit (once per visitor per visit, once per IP per 12h, capped per hour).
  let alerted = false;
  if (newVisit) {
    const ipAt = s.ipAlertedAt[ctx.ip];
    const ipRecentlyAlerted = ipAt && nowMs - new Date(ipAt).getTime() < NEW_VISIT_GAP_MS;
    const hour = nowIso.slice(0, 13);
    if (s.alertWindow.hour !== hour) s.alertWindow = { hour, count: 0 };
    if (ipRecentlyAlerted) {
      // same network already reported; it will show in the digest
    } else if (s.alertWindow.count >= MAX_ALERTS_PER_HOUR) {
      s.suppressedAlerts += 1;
    } else if (ctx.mailer) {
      s.alertWindow.count += 1;
      s.ipAlertedAt[ctx.ip] = nowIso;
      v.alertedAt = nowIso;
      const { subject, html } = buildArrivalEmail(v, now);
      alerted = await ctx.mailer.send(subject, html).catch(() => false);
      void logEmail('arrival', subject, 1, alerted);
    }
  }

  markDirty(v.visitorId);
  return { tracked: true, alerted };
}

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const sec = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

export function fmtTime(iso: string | undefined, timeZone = 'Pacific/Auckland'): string {
  if (!iso) return '-';
  try {
    return new Intl.DateTimeFormat('en-NZ', {
      timeZone,
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export interface VisitorSummary {
  location: string;
  device: string;
  visitSpanMs: number;
  activeMs: number;
  idleMs: number;
  hiddenMs: number;
  tabsTotal: number;
  tabsOpen: number;
  loads: number;
  reloads: number;
  maxScroll: number;
  tabs: { label: string; status: TabStatus; detail: string }[];
}

export function summarise(v: VisitorRecord, now: Date): VisitorSummary {
  const visitStartMs = new Date(v.visitStartedAt).getTime();
  const loads = Object.values(v.loads).filter(l => new Date(l.lastSignalAt).getTime() >= visitStartMs);
  const tabs = Object.values(v.tabs).filter(t => new Date(t.lastSignalAt).getTime() >= visitStartMs);
  const nowMs = now.getTime();
  const geo = v.geo;
  const location = [geo.city, geo.region, geo.country].filter(x => x && !/^Unknown/.test(x)).join(', ') || 'Unknown location';

  const tabRows = tabs.map((t, i) => {
    const status = tabStatus(t, now);
    const since = (iso: string) => `${fmtTime(iso)} NZT (${fmtDuration(nowMs - new Date(iso).getTime())} ago)`;
    let detail: string;
    switch (status) {
      case 'closed': {
        const closed = t.closedAt || t.pendingCloseAt!;
        detail = `Closed at ${since(closed)}; was open ${fmtDuration(new Date(closed).getTime() - new Date(t.openedAt).getTime())}`;
        break;
      }
      case 'lost':
        detail = `No signal since ${since(t.lastSignalAt)}. Probably closed without notice (crash, phone locked, browser killed) or the device went to sleep`;
        break;
      case 'active':
        detail = `Open and in use; last interaction ${since(t.lastInteractionAt)}`;
        break;
      case 'idle':
        detail = `Open on screen but idle since ${since(t.lastInteractionAt)}`;
        break;
      default:
        detail = `Open in the background since ${since(t.modeSince)}; last interaction ${since(t.lastInteractionAt)}`;
    }
    return {
      label: `Tab ${i + 1} (opened ${fmtTime(t.openedAt)} NZT, ${t.loads} load${t.loads === 1 ? '' : 's'}, ${t.reloads} reload${t.reloads === 1 ? '' : 's'})`,
      status,
      detail,
    };
  });

  const lastMs = Math.max(...tabs.map(t => new Date(t.closedAt || t.lastSignalAt).getTime()), new Date(v.lastSignalAt).getTime());
  return {
    location,
    device: describeUserAgent(v.userAgent),
    visitSpanMs: lastMs - visitStartMs,
    activeMs: loads.reduce((a, l) => a + l.activeMs, 0),
    idleMs: loads.reduce((a, l) => a + l.idleMs, 0),
    hiddenMs: loads.reduce((a, l) => a + l.hiddenMs, 0),
    tabsTotal: tabs.length,
    tabsOpen: tabRows.filter(t => t.status === 'active' || t.status === 'idle' || t.status === 'background').length,
    loads: tabs.reduce((a, t) => a + t.loads, 0),
    reloads: tabs.reduce((a, t) => a + t.reloads, 0),
    maxScroll: loads.reduce((a, l) => Math.max(a, l.maxScroll), 0),
    tabs: tabRows,
  };
}

// ---------------------------------------------------------------------------
// Email rendering
// ---------------------------------------------------------------------------
export function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STATUS_LABEL: Record<TabStatus, string> = {
  active: 'OPEN, ACTIVE',
  idle: 'OPEN, IDLE',
  background: 'OPEN, IN BACKGROUND',
  closed: 'CLOSED',
  lost: 'NO SIGNAL',
};

function row(label: string, value: string): string {
  return `<tr><td style="padding:4px 10px 4px 0;color:#475569;vertical-align:top;white-space:nowrap">${esc(label)}</td><td style="padding:4px 0;color:#0f172a">${value}</td></tr>`;
}

export function renderVisitorBlock(v: VisitorRecord, now: Date, opts: { sinceIso?: string; maxEvents?: number } = {}): string {
  const s = summarise(v, now);
  const g = v.geo;
  const visitorTz = v.meta.timezone || g.timezone;
  const vpn = assessVpn(g, v.meta.timezone, now);
  const localNow = visitorTz ? fmtTime(now.toISOString(), visitorTz) : '-';
  const clicks = v.clicks.filter(c => c.at >= v.visitStartedAt);
  const keyClicks = ['LinkedIn', 'GitHub'].map(k => `${k}: ${clicks.some(c => c.kind === k) ? '<b>yes</b>' : 'no'}`).join(' &middot; ');
  const pages = Object.entries(v.pages).map(([p, n]) => `${esc(p)} (${n}x)`).join(', ') || '-';
  const sections = Object.entries(v.sections).map(([id, n]) => `${esc(id)}${n > 1 ? ` (${n}x)` : ''}`).join(', ') || '-';
  const since = opts.sinceIso || v.visitStartedAt;
  const timeline = v.events.filter(e => e.at >= since).slice(-(opts.maxEvents ?? 60));

  return `
<div style="border:1px solid #cbd5e1;border-radius:10px;padding:16px;margin:0 0 18px 0;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:14px">
  <div style="font-size:16px;font-weight:700;color:#0f172a;margin-bottom:6px">${esc(s.location)} &middot; ${esc(s.device)}</div>
  <table style="border-collapse:collapse;font-size:13px">
    ${row('IP address', esc(v.ips.join(', ')))}
    ${row('Network / ISP', esc(g.isp || '-'))}
    ${row('VPN / proxy', `<b style="color:${vpn.level === 'likely' ? '#b91c1c' : vpn.level === 'possible' ? '#b45309' : '#0f172a'}">${esc(vpn.label)}</b><br><span style="color:#475569;font-size:12px">${vpn.reasons.map(esc).join('<br>')}</span>${vpn.level === 'likely' || vpn.level === 'possible' ? '<br><span style="color:#64748b;font-size:12px">The location above is the VPN server, not necessarily where the person is.</span>' : ''}`)}
    ${row('Approx. location', `${esc(g.place || '-')} (${esc(g.country_code)})${g.latitude != null ? ` &middot; <a href="https://www.google.com/maps?q=${esc(g.latitude)},${esc(g.longitude)}">map</a>` : ''} <span style="color:#64748b">IP-based, city-level at best</span>`)}
    ${row('Their timezone / local time', `${esc(visitorTz || '-')} &middot; ${esc(localNow)}`)}
    ${row('Language', esc(v.meta.language || v.acceptLanguage || '-'))}
    ${row('Screen / window', `${esc(v.meta.screen || '-')} / ${esc(v.meta.viewport || '-')}${v.meta.touch ? ' &middot; touch' : ''}`)}
    ${row('Came from', esc(v.meta.referrer || 'direct / unknown'))}
    ${row('Browser string', `<span style="color:#64748b;font-size:12px">${esc(v.userAgent)}</span>`)}
    ${row('First seen', `${esc(fmtTime(v.firstSeenAt))} NZT${v.visits > 1 ? ` &middot; visit #${v.visits}, this visit began ${esc(fmtTime(v.visitStartedAt))} NZT` : ''}`)}
    ${row('Last activity', `${esc(v.lastActivity)} at ${esc(fmtTime(v.lastActivityAt))} NZT (${esc(fmtDuration(now.getTime() - new Date(v.lastActivityAt).getTime()))} ago)`)}
    ${row('Time on site (this visit)', `${esc(fmtDuration(s.visitSpanMs))} span &middot; active ${esc(fmtDuration(s.activeMs))} &middot; idle on screen ${esc(fmtDuration(s.idleMs))} &middot; in background ${esc(fmtDuration(s.hiddenMs))}`)}
    ${row('Tabs', `${s.tabsTotal} opened, ${s.tabsOpen} still open &middot; ${s.loads} page loads, ${s.reloads} reloads`)}
    ${row('Pages', pages)}
    ${row('Sections viewed', sections)}
    ${row('Deepest scroll', `${s.maxScroll}%`)}
    ${row('Clicked', keyClicks)}
  </table>
  <div style="margin-top:10px;font-weight:600;color:#0f172a">Tabs</div>
  <ul style="margin:4px 0 0 18px;padding:0;font-size:13px">
    ${s.tabs.map(t => `<li><b>${esc(STATUS_LABEL[t.status])}</b> ${esc(t.label)}: ${esc(t.detail)}</li>`).join('')}
  </ul>
  ${clicks.length ? `<div style="margin-top:10px;font-weight:600;color:#0f172a">Clicks</div>
  <ul style="margin:4px 0 0 18px;padding:0;font-size:13px">${clicks.map(c => `<li>${esc(fmtTime(c.at))} &middot; <b>${esc(c.kind)}</b>: ${esc(c.label)}${c.href ? ` <span style="color:#64748b">${esc(c.href)}</span>` : ''}</li>`).join('')}</ul>` : ''}
  ${timeline.length ? `<div style="margin-top:10px;font-weight:600;color:#0f172a">Activity timeline (NZ time)</div>
  <ul style="margin:4px 0 0 18px;padding:0;font-size:12px;color:#334155">${timeline.map(e => `<li>${esc(fmtTime(e.at))} &middot; ${esc(e.text)}</li>`).join('')}</ul>` : ''}
</div>`;
}

function wrapEmail(title: string, intro: string, body: string): string {
  return `<!DOCTYPE html><html><body style="margin:0;padding:20px;background:#f8fafc">
<div style="max-width:720px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:20px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<h2 style="margin:0 0 6px 0;color:#0f172a;font-size:18px">${esc(title)}</h2>
<p style="margin:0 0 16px 0;color:#475569;font-size:13px">${intro}</p>
${body}
<p style="color:#94a3b8;font-size:11px;margin-top:16px">Sent by the visitor tracker on mainuddintalukdar.cloud. Location comes from the IP address and can be wrong (VPNs, mobile networks). "No signal" means the browser stopped reporting without a close event.</p>
</div></body></html>`;
}

export function buildArrivalEmail(v: VisitorRecord, now: Date): { subject: string; html: string } {
  const s = summarise(v, now);
  const vpn = assessVpn(v.geo, v.meta.timezone, now);
  const vpnTag = vpn.level === 'likely' ? ' [VPN likely]' : vpn.level === 'possible' ? ' [possible VPN]' : '';
  const subject = `Overseas visitor on your site: ${s.location}${vpnTag} (${describeUserAgent(v.userAgent)})`;
  const intro = `Someone from <b>${esc(s.location)}</b> just opened your website at ${esc(fmtTime(v.visitStartedAt))} NZT. Their activity is being tracked and will appear in the 4-hourly report until their tabs close.`;
  return { subject, html: wrapEmail('New overseas visitor', intro, renderVisitorBlock(v, now)) };
}

export function buildDigest(now: Date): { subject: string; html: string; count: number } | null {
  const s = getStore(now);
  const since = s.lastReportAt;
  const visitors = Object.values(s.visitors)
    .filter(v => v.lastSignalAt >= since)
    .sort((a, b) => (a.lastSignalAt < b.lastSignalAt ? 1 : -1));
  if (visitors.length === 0 && s.suppressedAlerts === 0) return null;

  const open = visitors.filter(v => summarise(v, now).tabsOpen > 0).length;
  const subject = `Overseas visitors report: ${visitors.length} visitor${visitors.length === 1 ? '' : 's'}, ${open} still open (${fmtTime(since)} to ${fmtTime(now.toISOString())} NZT)`;
  const intro =
    `Everyone from outside New Zealand with activity between <b>${esc(fmtTime(since))}</b> and <b>${esc(fmtTime(now.toISOString()))}</b> NZT. ` +
    `Totals cover each person's whole visit, including time before this window. Timelines show this window only.` +
    (s.suppressedAlerts ? ` ${s.suppressedAlerts} instant alert(s) were held back by the hourly limit; those visitors are listed here.` : '');
  const body = visitors.map(v => renderVisitorBlock(v, now, { sinceIso: since })).join('');
  return { subject, html: wrapEmail('Overseas visitors, last 4 hours', intro, body), count: visitors.length };
}

/** Sends the digest when 4 hours have passed since the last one. */
export async function maybeSendDigest(mailer: Mailer | null, now = new Date()): Promise<'sent' | 'empty' | 'not-due' | 'failed'> {
  await initStore(now).catch(() => {});
  const s = getStore(now);
  sweep(now);
  if (now.getTime() - new Date(s.lastReportAt).getTime() < REPORT_INTERVAL_MS) return 'not-due';
  const digest = buildDigest(now);
  if (!digest) {
    s.lastReportAt = now.toISOString();
    scheduleSave();
    return 'empty';
  }
  if (!mailer) return 'failed';
  const ok = await mailer.send(digest.subject, digest.html).catch(() => false);
  void logEmail('report', digest.subject, digest.count, ok);
  if (!ok) return 'failed';
  s.lastReportAt = now.toISOString();
  s.suppressedAlerts = 0;
  scheduleSave();
  return 'sent';
}
