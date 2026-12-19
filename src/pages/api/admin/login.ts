import type { APIRoute } from 'astro';
import { passwordRequired, verifyCredentials, adminUsername } from '@/lib/auth';
import { createChallenge } from '@/lib/otp';
import { sendOwnerNotification } from '@/lib/email';
import { clientIp, sendAccessAlert } from '@/lib/access-alert';
import { esc } from '@/lib/visitors';

export const prerender = false;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

function maskEmail(addr: string | undefined): string {
  if (!addr) return 'your inbox';
  const m = addr.match(/<([^>]+)>/);
  const email = (m ? m[1] : addr).trim();
  const [user, domain] = email.split('@');
  if (!domain) return 'your inbox';
  return `${user.slice(0, 2)}***@${domain}`;
}

/** Tells the login form whether a password step is configured. */
export const GET: APIRoute = async () => json({ passwordRequired: passwordRequired() });

/** Step 1: emails a 6-digit sign-in code to the owner. */
export const POST: APIRoute = async ({ request, clientAddress }) => {
  let addr: string | undefined;
  try {
    addr = clientAddress;
  } catch {}
  try {
    const body = await request.json().catch(() => ({}));
    const ip = clientIp(request, addr);

    if (passwordRequired()) {
      const username = typeof body?.username === 'string' && body.username.trim() ? body.username : adminUsername();
      if (!verifyCredentials(username, typeof body?.password === 'string' ? body.password : '')) {
        void sendAccessAlert('failed-attempt', request, { clientAddress: addr, note: 'Wrong password on the sign-in form' });
        return json({ success: false, error: 'Invalid password.' }, 401);
      }
    }

    const challenge = createChallenge(ip);
    if (!challenge.ok) return json({ success: false, error: challenge.error }, 429);

    const to = process.env.VISITOR_NOTIFY_EMAIL || process.env.RESEND_NOTIFY_EMAIL;
    const html = `<!DOCTYPE html><html><body style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;padding:20px;background:#f8fafc">
<div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px">
<p style="color:#475569;margin:0 0 8px 0">Your sign-in code for the mainuddintalukdar.cloud admin area:</p>
<p style="font-size:32px;letter-spacing:8px;font-weight:700;color:#0f172a;margin:8px 0 16px 0">${esc(challenge.code)}</p>
<p style="color:#475569;font-size:13px;margin:0">Valid for 10 minutes, single use. Requested from IP ${esc(ip)}. If you did not ask for this, ignore it: nobody can sign in without the code.</p>
</div></body></html>`;
    const sent = await sendOwnerNotification(`Admin sign-in code: ${challenge.code}`, html);
    if (!sent) return json({ success: false, error: 'Could not send the code email. Try again shortly.' }, 502);

    return json({ success: true, challengeId: challenge.challengeId, sentTo: maskEmail(to), expiresInMinutes: 10 });
  } catch (err: any) {
    console.error('[Admin Login Error]', err);
    return json({ success: false, error: 'An error occurred during sign-in.' }, 500);
  }
};
