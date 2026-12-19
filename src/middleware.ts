import { defineMiddleware } from 'astro:middleware';
import {
  extractClientIp,
  extractRequestMetadata,
  recordTrafficHit,
  resolveIpGeoLocation,
  shouldTrackRequestPath,
} from '@/lib/traffic';
import { shouldBlockVpn, blockedResponse, vpnBlockEnabled } from '@/lib/vpn-block';
import { logAccess } from '@/lib/visitors';
import { ensureVisitorReportScheduler } from '@/lib/visitor-scheduler';

export const onRequest = defineMiddleware(async (context, next) => {
  const { request, url } = context;
  ensureVisitorReportScheduler();

  // Block VPN / proxy / Tor visitors before anything else (geo lookups are cached per IP).
  if (vpnBlockEnabled() && !url.pathname.startsWith('/_astro/') && url.pathname !== '/api/health') {
    let addr: string | undefined;
    try {
      addr = context.clientAddress;
    } catch {}
    const ip = extractClientIp(request, addr).replace(/^::ffff:/, '');
    const userAgent = request.headers.get('user-agent') || '';
    const geo = await resolveIpGeoLocation(ip, request).catch(() => null);
    if (shouldBlockVpn({ ip, path: url.pathname, userAgent, geo })) {
      const location = geo ? [geo.city, geo.region, geo.country].filter(x => x && !/^Unknown/.test(x)).join(', ') : 'Unknown location';
      logAccess({ kind: 'vpn-blocked', ip, location, user_agent: userAgent, view: url.pathname }, { isp: geo?.isp, geo });
      return blockedResponse(url.pathname.startsWith('/api/'));
    }
  }

  if (shouldTrackRequestPath(url.pathname)) {
    let clientAddress: string | undefined;
    try {
      clientAddress = context.clientAddress;
    } catch {
      clientAddress = undefined;
    }

    const ip = extractClientIp(request, clientAddress);
    const metadata = extractRequestMetadata(request);
    const userAgent = request.headers.get('user-agent') || 'unknown';
    const referer = request.headers.get('referer') || null;
    const acceptLanguage = request.headers.get('accept-language') || null;

    // Record asynchronously so visitor page rendering is never delayed
    recordTrafficHit({
      ip_address: ip,
      path: url.pathname + (url.search || ''),
      method: request.method,
      user_agent: userAgent,
      referer,
      accept_language: acceptLanguage,
      metadata,
    }).catch(err => {
      console.warn('[Traffic Middleware] Failed to record traffic hit:', err);
    });
  }

  return next();
});
