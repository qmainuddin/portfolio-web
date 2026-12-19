import { defineMiddleware } from 'astro:middleware';
import {
  extractClientIp,
  extractRequestMetadata,
  recordTrafficHit,
  shouldTrackRequestPath,
} from '@/lib/traffic';
import { ensureVisitorReportScheduler } from '@/lib/visitor-scheduler';

export const onRequest = defineMiddleware(async (context, next) => {
  const { request, url } = context;
  ensureVisitorReportScheduler();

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
