import type { APIRoute } from 'astro';
import { verifyAdminSession } from '@/lib/auth';
import { sendAccessAlert, tokenFingerprint } from '@/lib/access-alert';
import fs from 'node:fs';
import path from 'node:path';

export const prerender = false;

export const GET: APIRoute = async ({ request, clientAddress }) => {
  const session = verifyAdminSession(request);

  if (!session.authenticated) {
    return new Response(
      JSON.stringify({ authenticated: false }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  }

  // Someone is inside a private view: alert the owner (at most every 30 min per session and IP).
  let addr: string | undefined;
  try {
    addr = clientAddress;
  } catch {}
  const view = new URL(request.headers.get('referer') || request.url).pathname;
  void sendAccessAlert('opened-private-view', request, {
    clientAddress: addr,
    view,
    throttleKey: tokenFingerprint(request),
    note: 'An existing signed-in session opened the admin area',
  });

  // Get active resume stats
  let resumeStats = {
    exists: false,
    filename: 'Mainuddin_Talukdar_Resume.pdf',
    sizeBytes: 0,
    sizeFormatted: '0 KB',
    lastModified: '',
  };

  const resumePath = path.resolve(process.cwd(), 'public/assets/Mainuddin_Talukdar_Resume.pdf');
  if (fs.existsSync(resumePath)) {
    const stat = fs.statSync(resumePath);
    resumeStats = {
      exists: true,
      filename: 'Mainuddin_Talukdar_Resume.pdf',
      sizeBytes: stat.size,
      sizeFormatted: `${(stat.size / 1024).toFixed(1)} KB`,
      lastModified: stat.mtime.toISOString(),
    };
  }

  return new Response(
    JSON.stringify({
      authenticated: true,
      user: { username: session.username },
      resume: resumeStats,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
};
