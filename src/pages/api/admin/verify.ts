import type { APIRoute } from 'astro';
import { createSessionToken, createAdminSessionCookie, adminUsername } from '@/lib/auth';
import { verifyChallenge } from '@/lib/otp';
import { sendAccessAlert, primeViewAlert } from '@/lib/access-alert';

export const prerender = false;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });

/** Step 2: checks the emailed code and starts a session. */
export const POST: APIRoute = async ({ request, clientAddress }) => {
  let addr: string | undefined;
  try {
    addr = clientAddress;
  } catch {}
  try {
    const body = await request.json().catch(() => ({}));
    const challengeId = typeof body?.challengeId === 'string' ? body.challengeId : '';
    const code = typeof body?.code === 'string' ? body.code.replace(/\s+/g, '') : '';
    if (!/^[a-f0-9]{32}$/.test(challengeId) || !/^\d{6}$/.test(code)) {
      return json({ success: false, error: 'Enter the 6-digit code from the email.' }, 400);
    }

    const result = verifyChallenge(challengeId, code);
    if (!result.ok) {
      if (result.locked) void sendAccessAlert('failed-attempt', request, { clientAddress: addr, note: '5 wrong sign-in codes; code cancelled' });
      return json({ success: false, error: result.error }, 401);
    }

    const username = adminUsername();
    const token = createSessionToken(username);
    primeViewAlert(token, request, addr);
    // Alert the owner immediately, but never block sign-in on email delivery.
    void sendAccessAlert('signed-in', request, { clientAddress: addr, view: '/admin', note: 'Signed in with an emailed one-time code' });

    return json({ success: true, user: { username } }, 200, { 'Set-Cookie': createAdminSessionCookie(token) });
  } catch (err) {
    console.error('[Admin Verify Error]', err);
    return json({ success: false, error: 'An error occurred during sign-in.' }, 500);
  }
};
