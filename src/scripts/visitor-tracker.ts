/**
 * Visitor activity tracker. Sends small batches to /api/track:
 * page loads and reloads, tabs, time active / idle / in background, scroll depth,
 * sections viewed, clicks, and tab close (pagehide). The server only keeps
 * visitors from outside New Zealand.
 */
const ENDPOINT = '/api/track';
const IDLE_AFTER_MS = 60_000;
const BEAT_MS = 30_000;

type Mode = 'active' | 'idle' | 'background';
interface Ev {
  type: string;
  at: number;
  [k: string]: unknown;
}

function uid(): string {
  try {
    if (crypto.randomUUID) return crypto.randomUUID();
  } catch {}
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function stored(storage: Storage | undefined, key: string): string {
  try {
    const existing = storage?.getItem(key);
    if (existing && /^[A-Za-z0-9-]{8,64}$/.test(existing)) return existing;
    const fresh = uid();
    storage?.setItem(key, fresh);
    return fresh;
  } catch {
    return uid();
  }
}

function start(): void {
  if (location.pathname.startsWith('/admin') || (navigator as any).webdriver) return;

  const visitorId = stored(window.localStorage, 'mt_vid');
  const tabId = stored(window.sessionStorage, 'mt_tid');
  const loadId = uid();
  const navEntry = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  const navType = navEntry?.type || 'navigate';

  let queue: Ev[] = [];
  let metaSent = false;
  let lastInteraction = Date.now();
  let lastTick = Date.now();
  let mode: Mode = document.visibilityState === 'visible' ? 'active' : 'background';
  const totals = { active: 0, idle: 0, background: 0 };
  let maxScroll = 0;
  const milestones = new Set<number>();
  const seenSections = new Set<string>();

  const push = (type: string, extra: Record<string, unknown> = {}) => queue.push({ type, at: Date.now(), ...extra });

  function tick(): void {
    const now = Date.now();
    totals[mode] += now - lastTick;
    lastTick = now;
    if (mode === 'active' && now - lastInteraction > IDLE_AFTER_MS) {
      mode = 'idle';
      push('idle');
    }
  }

  function payload() {
    tick();
    const body: Record<string, unknown> = {
      v: visitorId,
      t: tabId,
      l: loadId,
      now: Date.now(),
      events: queue.slice(0, 60),
      state: {
        mode,
        activeMs: totals.active,
        idleMs: totals.idle,
        hiddenMs: totals.background,
        maxScroll,
        lastInteractionAt: lastInteraction,
        path: location.pathname,
        title: document.title.slice(0, 200),
      },
    };
    if (!metaSent) {
      body.meta = {
        referrer: document.referrer.slice(0, 500) || undefined,
        screen: `${screen.width}x${screen.height}`,
        viewport: `${innerWidth}x${innerHeight}`,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        language: navigator.language,
        platform: (navigator as any).userAgentData?.platform || navigator.platform,
        touch: 'ontouchstart' in window || navigator.maxTouchPoints > 0,
      };
    }
    queue = queue.slice(60);
    return JSON.stringify(body);
  }

  function send(useBeacon = false): void {
    const body = payload();
    metaSent = true;
    try {
      if (useBeacon && navigator.sendBeacon) {
        navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'application/json' }));
        return;
      }
      fetch(ENDPOINT, { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'application/json' } }).catch(() => {});
    } catch {}
  }

  function interacted(): void {
    const now = Date.now();
    if (mode === 'idle') {
      tick();
      mode = 'active';
      push('active');
    }
    lastInteraction = now;
  }

  let moveThrottle = 0;
  window.addEventListener('pointerdown', interacted, { passive: true });
  window.addEventListener('keydown', interacted, { passive: true });
  window.addEventListener('touchstart', interacted, { passive: true });
  window.addEventListener('wheel', interacted, { passive: true });
  window.addEventListener(
    'mousemove',
    () => {
      const now = Date.now();
      if (now - moveThrottle > 2000) {
        moveThrottle = now;
        interacted();
      }
    },
    { passive: true }
  );

  window.addEventListener(
    'scroll',
    () => {
      interacted();
      const doc = document.documentElement;
      const pct = Math.min(100, Math.round(((scrollY + innerHeight) / Math.max(doc.scrollHeight, 1)) * 100));
      if (pct > maxScroll) maxScroll = pct;
      for (const m of [25, 50, 75, 100]) {
        if (pct >= m && !milestones.has(m)) {
          milestones.add(m);
          push('scroll', { pct: m });
        }
      }
    },
    { passive: true }
  );

  document.addEventListener('visibilitychange', () => {
    tick();
    if (document.visibilityState === 'hidden') {
      mode = 'background';
      push('hidden');
      send(true);
    } else {
      mode = 'active';
      lastInteraction = Date.now();
      push('visible');
      send();
    }
  });

  document.addEventListener(
    'click',
    e => {
      const el = (e.target as Element | null)?.closest('a, button');
      if (!el) return;
      const label = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (el.tagName === 'A') {
        const href = (el as HTMLAnchorElement).href;
        push('click', { href: href.slice(0, 500), label });
        // An outbound link may unload or background the page: send right away.
        send(true);
      } else {
        push('click', { label });
      }
    },
    { capture: true }
  );

  window.addEventListener('open-resume-modal', () => push('resume-form'));

  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).id;
          if (entry.isIntersecting && id && !seenSections.has(id)) {
            seenSections.add(id);
            push('section', { id });
          }
        }
      },
      { threshold: 0.35 }
    );
    document.querySelectorAll('section[id]').forEach(s => io.observe(s));
  }

  window.addEventListener('pagehide', e => {
    push('pagehide', { persisted: (e as PageTransitionEvent).persisted });
    send(true);
  });
  window.addEventListener('pageshow', e => {
    if ((e as PageTransitionEvent).persisted) {
      lastTick = Date.now();
      push('restore');
      send();
    }
  });

  push('load', { path: location.pathname, title: document.title.slice(0, 200), navType });
  send();
  setInterval(() => send(), BEAT_MS);
}

start();
