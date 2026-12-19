/**
 * Blocks visitors whose IP is listed as a VPN, proxy or Tor exit (ip-api "proxy" flag).
 *
 * Deliberately NOT blocked: plain data-centre IPs (search engines, link previews and
 * corporate networks use them) and browser-clock mismatches (travellers). Known search
 * and social crawlers are let through so the site stays indexable and shareable.
 * If the IP lookup fails, the visitor is allowed (fail open), so an outage never takes the site down.
 *
 * Switch off with BLOCK_VPN=false. Always-allowed IPs: BLOCK_VPN_ALLOW_IPS (comma-separated).
 */
import type { GeoLocationInfo } from './traffic';
import { isPrivateIp } from './traffic';

const CRAWLERS = /googlebot|google-inspectiontool|bingbot|duckduckbot|applebot|yandexbot|linkedinbot|facebookexternalhit|twitterbot|slackbot|discordbot|whatsapp|telegrambot/i;
const EXEMPT_PATHS = /^\/(_astro\/|favicon|robots\.txt|sitemap|api\/health)/;

export function vpnBlockEnabled(): boolean {
  return (process.env.BLOCK_VPN || 'true').toLowerCase() !== 'false';
}

export function shouldBlockVpn(params: { ip: string; path: string; userAgent: string; geo: GeoLocationInfo | null }): boolean {
  if (!vpnBlockEnabled()) return false;
  const ip = params.ip.replace(/^::ffff:/, '');
  if (isPrivateIp(ip)) return false;
  if (EXEMPT_PATHS.test(params.path)) return false;
  if (CRAWLERS.test(params.userAgent || '')) return false;
  const allow = (process.env.BLOCK_VPN_ALLOW_IPS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (allow.includes(ip)) return false;
  return params.geo?.proxy === true;
}

export function blockedResponse(isApi: boolean): Response {
  if (isApi) {
    return new Response(JSON.stringify({ success: false, error: 'VPN and proxy connections are not allowed.', code: 'VPN_BLOCKED' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>VPN connections are not supported</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f2f6f3;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#12221a}
.c{max-width:460px;margin:24px;padding:28px;background:#fff;border:1px solid #d6e2da;border-radius:20px;text-align:center}
h1{font-size:20px;margin:0 0 10px}p{color:#3b5446;font-size:14px;line-height:1.6;margin:0 0 10px}a{color:#2d6a4f;font-weight:600}</style></head>
<body><div class="c"><h1>Please turn off your VPN</h1>
<p>This site does not accept connections through VPNs, proxies or Tor.</p>
<p>Turn off your VPN (or iCloud Private Relay) and reload the page.</p>
<p>You can also reach me on <a href="https://linkedin.com/in/mainuddintalukdar" rel="noopener noreferrer">LinkedIn</a>.</p></div></body></html>`;
  return new Response(html, { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
