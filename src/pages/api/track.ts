import type { APIRoute } from 'astro';
import { z } from 'zod';
import { extractClientIp, resolveIpGeoLocation } from '@/lib/traffic';
import { ingest } from '@/lib/visitors';
import { ownerMailer } from '@/lib/visitor-scheduler';

export const prerender = false;

const MAX_BODY_BYTES = 32 * 1024;
const id = z.string().regex(/^[A-Za-z0-9-]{8,64}$/);
const str = (max: number) => z.string().max(2000).transform(s => s.slice(0, max));

export const trackSchema = z.object({
  v: id,
  t: id,
  l: id,
  now: z.number().finite(),
  events: z
    .array(
      z.object({
        type: z.enum(['load', 'restore', 'visible', 'hidden', 'idle', 'active', 'scroll', 'section', 'click', 'resume-form', 'pagehide']),
        at: z.number().finite(),
        path: str(300).optional(),
        title: str(200).optional(),
        navType: z.enum(['navigate', 'reload', 'back_forward', 'prerender']).optional(),
        pct: z.number().min(0).max(100).optional(),
        id: str(60).optional(),
        href: str(500).optional(),
        label: str(120).optional(),
        persisted: z.boolean().optional(),
      })
    )
    .max(60),
  state: z.object({
    mode: z.enum(['active', 'idle', 'background']),
    activeMs: z.number().min(0).max(1e10),
    idleMs: z.number().min(0).max(1e10),
    hiddenMs: z.number().min(0).max(1e10),
    maxScroll: z.number().min(0).max(100),
    lastInteractionAt: z.number().finite(),
    path: str(300),
    title: str(200).optional(),
  }),
  meta: z
    .object({
      referrer: str(500).optional(),
      screen: str(40).optional(),
      viewport: str(40).optional(),
      timezone: str(60).optional(),
      language: str(60).optional(),
      platform: str(60).optional(),
      touch: z.boolean().optional(),
    })
    .optional(),
});

// Simple per-IP rate limit: 120 posts per minute.
const hits = new Map<string, { minute: number; count: number }>();
function rateLimited(ip: string): boolean {
  const minute = Math.floor(Date.now() / 60000);
  const h = hits.get(ip);
  if (!h || h.minute !== minute) {
    if (hits.size > 10000) hits.clear();
    hits.set(ip, { minute, count: 1 });
    return false;
  }
  h.count += 1;
  return h.count > 120;
}

export const POST: APIRoute = async ({ request, clientAddress }) => {
  try {
    let addr: string | undefined;
    try {
      addr = clientAddress;
    } catch {}
    const ip = extractClientIp(request, addr).replace(/^::ffff:/, '');
    if (rateLimited(ip)) return new Response(null, { status: 429 });

    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return new Response(null, { status: 413 });

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return new Response(null, { status: 400 });
    }
    const parsed = trackSchema.safeParse(json);
    if (!parsed.success) return new Response(null, { status: 400 });

    const geo = await resolveIpGeoLocation(ip, request);
    await ingest(parsed.data, {
      ip,
      userAgent: request.headers.get('user-agent') || '',
      acceptLanguage: request.headers.get('accept-language'),
      geo,
      mailer: ownerMailer,
    });
    return new Response(null, { status: 204 });
  } catch (err) {
    console.warn('[Track] failed:', err);
    return new Response(null, { status: 204 });
  }
};
