/**
 * Emails the owner the moment someone signs in to, or opens, a private view, with everything
 * the request reveals (IP, approximate location, network, device, browser headers, time).
 */
import crypto from 'node:crypto';
import { extractClientIp, extractRequestMetadata, resolveIpGeoLocation } from './traffic';
import { sendOwnerNotification } from './email';
import { describeUserAgent, esc, fmtTime, logAccess, assessVpn } from './visitors';

export type AccessKind = 'signed-in' | 'opened-private-view' | 'code-requested' | 'failed-attempt';

const VIEW_ALERT_EVERY_MS = 30 * 60 * 1000;
const FAIL_ALERT_EVERY_MS = 15 * 60 * 1000;
const lastAlert = new Map<string, number>();

const TITLES: Record<AccessKind, string> = {
  'signed-in': 'Someone signed in to your private admin area',
  'opened-private-view': 'Your private admin area was opened',
  'code-requested': 'A sign-in code was requested',
  'failed-attempt': 'Failed sign-in attempt on your admin area',
};

export function clientIp(request: Request, clientAddress?: string): string {
  return extractClientIp(request, clientAddress).replace(/^::ffff:/, '');
}

/** Returns false when the alert was skipped by throttling. */
export async function sendAccessAlert(
  kind: AccessKind,
  request: Request,
  opts: { clientAddress?: string; view?: string; note?: string; throttleKey?: string } = {}
): Promise<boolean> {
  const ip = clientIp(request, opts.clientAddress);
  const now = Date.now();
  const every = kind === 'opened-private-view' ? VIEW_ALERT_EVERY_MS : kind === 'failed-attempt' ? FAIL_ALERT_EVERY_MS : 0;
  if (every) {
    const key = `${kind}:${opts.throttleKey || ''}:${ip}`;
    const last = lastAlert.get(key) || 0;
    if (now - last < every) return false;
    lastAlert.set(key, now);
    if (lastAlert.size > 5000) lastAlert.clear();
  }

  const geo = await resolveIpGeoLocation(ip, request).catch(() => null);
  const meta = extractRequestMetadata(request);
  const ua = request.headers.get('user-agent') || 'unknown';
  const location = geo ? [geo.city, geo.region, geo.country].filter(x => x && !/^Unknown/.test(x)).join(', ') || 'Unknown location' : 'Unknown location';
  const at = new Date().toISOString();
  const vpn = geo ? assessVpn(geo) : null;
  const vpnTag = vpn?.level === 'likely' ? ' [VPN likely]' : vpn?.level === 'possible' ? ' [possible VPN]' : '';
  const view = opts.view || new URL(request.url).pathname;

  logAccess({ kind, ip, location, user_agent: ua, view }, { view, note: opts.note, geo, vpn, headers: meta.headers });

  const row = (k: string, v: string) =>
    `<tr><td style="padding:4px 10px 4px 0;color:#475569;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:4px 0;color:#0f172a">${v}</td></tr>`;
  const headerRows = Object.entries(meta.headers as Record<string, string>)
    .map(([k, v]) => `<tr><td style="padding:2px 10px 2px 0;color:#64748b;font-size:12px;vertical-align:top">${esc(k)}</td><td style="padding:2px 0;font-size:12px;color:#334155;word-break:break-all">${esc(v)}</td></tr>`)
    .join('');

  const html = `<!DOCTYPE html><html><body style="margin:0;padding:20px;background:#f8fafc">
<div style="max-width:720px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:20px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:14px">
<h2 style="margin:0 0 6px 0;color:#0f172a;font-size:18px">${esc(TITLES[kind])}</h2>
<p style="margin:0 0 14px 0;color:#475569;font-size:13px">If this was not you, sign-in codes come only to this inbox, so do not share them. You can end all sessions by setting a new ADMIN_SESSION_SECRET.</p>
<table style="border-collapse:collapse;font-size:13px">
${row('When', `${esc(fmtTime(at))} NZT (${esc(at)})`)}
${row('Private view', esc(view))}
${opts.note ? row('Detail', esc(opts.note)) : ''}
${row('IP address', esc(ip))}
${row('Approx. location', `${esc(location)}${geo?.place ? ` (${esc(geo.place)})` : ''}${geo?.latitude != null ? ` &middot; <a href="https://www.google.com/maps?q=${esc(geo.latitude)},${esc(geo.longitude)}">map</a>` : ''}`)}
${row('Network / ISP', esc(geo?.isp || '-'))}
${row('VPN / proxy', vpn ? `<b style="color:${vpn.level === 'likely' ? '#b91c1c' : vpn.level === 'possible' ? '#b45309' : '#0f172a'}">${esc(vpn.label)}</b><br><span style="color:#475569;font-size:12px">${vpn.reasons.map(esc).join('<br>')}</span>` : '-')}
${row('Their timezone', esc(geo?.timezone || '-'))}
${row('Device', esc(describeUserAgent(ua)))}
${row('Browser string', esc(ua))}
${row('Language', esc(request.headers.get('accept-language') || '-'))}
${row('Came from', esc(request.headers.get('referer') || '-'))}
</table>
<div style="margin-top:12px;font-weight:600;color:#0f172a">All request headers (cookies and auth tokens removed)</div>
<table style="border-collapse:collapse;margin-top:4px">${headerRows}</table>
</div></body></html>`;

  return sendOwnerNotification(`${TITLES[kind]}: ${location}${vpnTag} (${ip})`, html);
}

/** Called right after sign-in so the follow-up page load does not send a second email. */
export function primeViewAlert(token: string, request: Request, clientAddress?: string): void {
  const fp = crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
  lastAlert.set(`opened-private-view:${fp}:${clientIp(request, clientAddress)}`, Date.now());
}

export function tokenFingerprint(request: Request): string {
  const cookie = request.headers.get('cookie') || '';
  const m = cookie.match(/admin_session=([^;]+)/);
  return m ? crypto.createHash('sha256').update(m[1]).digest('hex').slice(0, 16) : 'none';
}
