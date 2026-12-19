import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { POST as loginPost } from '@/pages/api/admin/login';
import { POST as logoutPost } from '@/pages/api/admin/logout';
import { GET as sessionGet } from '@/pages/api/admin/session';
import { POST as uploadResumePost } from '@/pages/api/admin/upload-resume';
import { createSessionToken } from '@/lib/auth';
import { POST as verifyPost } from '@/pages/api/admin/verify';
import { resetOtpForTests, lastCodeForTests } from '@/lib/otp';

describe('Admin API Endpoints Integration', () => {
  it('signs in with an emailed one-time code (request code, then verify)', async () => {
    resetOtpForTests();
    const req = new Request('http://localhost:4321/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.7' },
      body: JSON.stringify({}),
    });
    const res = await loginPost({ request: req } as any);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.challengeId).toMatch(/^[a-f0-9]{32}$/);
    expect(res.headers.get('Set-Cookie')).toBeNull();

    const bad = await verifyPost({
      request: new Request('http://localhost:4321/api/admin/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: json.challengeId, code: lastCodeForTests === '000000' ? '111111' : '000000' }),
      }),
    } as any);
    expect(bad.status).toBe(401);

    const ok = await verifyPost({
      request: new Request('http://localhost:4321/api/admin/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: json.challengeId, code: lastCodeForTests }),
      }),
    } as any);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Set-Cookie')).toContain('admin_session=');

    // single use
    const again = await verifyPost({
      request: new Request('http://localhost:4321/api/admin/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: json.challengeId, code: lastCodeForTests }),
      }),
    } as any);
    expect(again.status).toBe(401);
  });

  it('requires the password before sending a code when ADMIN_PASSWORD is set', async () => {
    resetOtpForTests();
    process.env.ADMIN_PASSWORD = 'pw-for-test';
    const res = await loginPost({
      request: new Request('http://localhost:4321/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'IncorrectPassword' }),
      }),
    } as any);
    expect(res.status).toBe(401);
    const good = await loginPost({
      request: new Request('http://localhost:4321/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'pw-for-test' }),
      }),
    } as any);
    expect(good.status).toBe(200);
    delete process.env.ADMIN_PASSWORD;
  });

  it('rate-limits code requests per IP', async () => {
    resetOtpForTests();
    const make = () =>
      loginPost({
        request: new Request('http://localhost:4321/api/admin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.9' },
          body: '{}',
        }),
      } as any);
    for (let i = 0; i < 3; i++) expect((await make()).status).toBe(200);
    expect((await make()).status).toBe(429);
  });

  it('rejects unauthenticated access to GET /api/admin/session', async () => {
    const mockRequest = new Request('http://localhost:4321/api/admin/session');
    const response = await sessionGet({ request: mockRequest } as any);
    expect(response.status).toBe(401);
  });

  it('returns user and resume info on GET /api/admin/session when authenticated', async () => {
    const token = createSessionToken('qmain');
    const mockRequest = new Request('http://localhost:4321/api/admin/session', {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    const response = await sessionGet({ request: mockRequest } as any);
    expect(response.status).toBe(200);

    const json = await response.json();
    expect(json.authenticated).toBe(true);
    expect(json.user.username).toBe('qmain');
    expect(json.resume).toBeDefined();
  });

  it('rejects upload without authentication via POST /api/admin/upload-resume', async () => {
    const mockRequest = new Request('http://localhost:4321/api/admin/upload-resume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileBase64: Buffer.from('%PDF-1.4 sample').toString('base64') }),
    });

    const response = await uploadResumePost({ request: mockRequest } as any);
    expect(response.status).toBe(401);
  });

  it('rejects upload of non-PDF file via POST /api/admin/upload-resume', async () => {
    const token = createSessionToken('qmain');
    const mockRequest = new Request('http://localhost:4321/api/admin/upload-resume', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ fileBase64: Buffer.from('plain text not a pdf').toString('base64') }),
    });

    const response = await uploadResumePost({ request: mockRequest } as any);
    expect(response.status).toBe(400);
    const json = await response.json();
    expect(json.error).toContain('PDF');
  });

  it('successfully uploads and replaces resume via POST /api/admin/upload-resume', async () => {
    const token = createSessionToken('qmain');
    const resumePath = path.resolve(process.cwd(), 'public/assets/Mainuddin_Talukdar_Resume.pdf');
    const originalPdf = fs.existsSync(resumePath) ? fs.readFileSync(resumePath) : Buffer.from('%PDF-1.4\n%Official-Resume');
    const base64Pdf = originalPdf.toString('base64');

    const mockRequest = new Request('http://localhost:4321/api/admin/upload-resume', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ fileBase64: base64Pdf, filename: 'Mainuddin_Talukdar_Resume.pdf' }),
    });

    const response = await uploadResumePost({ request: mockRequest } as any);
    expect(response.status).toBe(200);

    const json = await response.json();
    expect(json.success).toBe(true);
    expect(json.message).toContain('uploaded and published');
    expect(json.data.filename).toBe('Mainuddin_Talukdar_Resume.pdf');
  });

  it('logs out and clears session via POST /api/admin/logout', async () => {
    const mockRequest = new Request('http://localhost:4321/api/admin/logout', {
      method: 'POST',
    });

    const response = await logoutPost({ request: mockRequest } as any);
    expect(response.status).toBe(200);
    expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
  });
});
