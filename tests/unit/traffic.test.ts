import { describe, it, expect, beforeEach } from 'vitest';
import {
  extractClientIp,
  extractRequestMetadata,
  recordTrafficHit,
  queryTrafficRecords,
  shouldTrackRequestPath,
  mockSiteTraffic,
  FIVE_MINUTES_MS,
} from '@/lib/traffic';
import { GET as trafficGet } from '@/pages/api/admin/traffic';
import { createSessionToken } from '@/lib/auth';

describe('Site Traffic Telemetry & 5-Minute Frequency Logic', () => {
  beforeEach(() => {
    mockSiteTraffic.length = 0;
  });

  it('extracts client IP from x-forwarded-for, x-real-ip, and cf-connecting-ip headers', () => {
    const req1 = new Request('https://mainuddintalukdar.cloud/', {
      headers: { 'x-forwarded-for': '203.118.142.15, 172.18.0.1' },
    });
    expect(extractClientIp(req1)).toBe('203.118.142.15');

    const req2 = new Request('https://mainuddintalukdar.cloud/', {
      headers: { 'cf-connecting-ip': '122.56.201.10' },
    });
    expect(extractClientIp(req2)).toBe('122.56.201.10');
  });

  it('extracts full request metadata while stripping sensitive auth/cookie headers', () => {
    const req = new Request('https://mainuddintalukdar.cloud/?utm_source=linkedin', {
      headers: {
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
        'accept-language': 'en-NZ,en;q=0.9',
        cookie: 'admin_session=secret',
        authorization: 'Bearer secret',
      },
    });

    const meta = extractRequestMetadata(req);
    expect(meta.query).toEqual({ utm_source: 'linkedin' });
    expect(meta.headers['user-agent']).toContain('Macintosh');
    expect(meta.headers['cookie']).toBeUndefined();
    expect(meta.headers['authorization']).toBeUndefined();
  });

  it('filters out static assets and admin polling routes from visitor tracking', () => {
    expect(shouldTrackRequestPath('/')).toBe(true);
    expect(shouldTrackRequestPath('/api/request-resume')).toBe(true);
    expect(shouldTrackRequestPath('/_astro/client.js')).toBe(false);
    expect(shouldTrackRequestPath('/api/admin/traffic')).toBe(false);
    expect(shouldTrackRequestPath('/api/health')).toBe(false);
    expect(shouldTrackRequestPath('/images/profile.jpg')).toBe(false);
  });

  it('does NOT increment frequency when the same IP hits within 5 minutes, but increments beyond 5 minutes', async () => {
    const baseTime = new Date('2026-11-29T00:00:00.000Z');
    const ip = '202.36.75.10';
    const sampleGeo = {
      place: 'Riccarton, Canterbury',
      city: 'Christchurch',
      region: 'Canterbury',
      country: 'New Zealand',
      country_code: 'NZ',
    };

    // Hit 1 at T+0m
    const first = await recordTrafficHit({
      ip_address: ip,
      path: '/',
      method: 'GET',
      user_agent: 'Mozilla/5.0',
      metadata: { host: 'mainuddintalukdar.cloud' },
      geo: sampleGeo,
      now: baseTime,
    });
    expect(first.frequency).toBe(1);
    expect(first.total_hits).toBe(1);
    expect(first.place).toBe('Riccarton, Canterbury');
    expect(first.city).toBe('Christchurch');
    expect(first.country).toBe('New Zealand');

    // Hit 2 at T+2 minutes (within 5-min window -> frequency stays 1, total_hits becomes 2)
    const twoMinsLater = new Date(baseTime.getTime() + 2 * 60 * 1000);
    const second = await recordTrafficHit({
      ip_address: ip,
      path: '/#projects',
      method: 'GET',
      user_agent: 'Mozilla/5.0',
      metadata: { host: 'mainuddintalukdar.cloud' },
      geo: sampleGeo,
      now: twoMinsLater,
    });
    expect(second.frequency).toBe(1);
    expect(second.total_hits).toBe(2);

    // Hit 3 at T+6 minutes (beyond 5-min window from T+0 -> frequency increments to 2)
    const sixMinsLater = new Date(baseTime.getTime() + FIVE_MINUTES_MS + 60 * 1000);
    const third = await recordTrafficHit({
      ip_address: ip,
      path: '/api/request-resume',
      method: 'POST',
      user_agent: 'Mozilla/5.0',
      metadata: { host: 'mainuddintalukdar.cloud' },
      geo: sampleGeo,
      now: sixMinsLater,
    });
    expect(third.frequency).toBe(2);
    expect(third.total_hits).toBe(3);

    // Hit 4 at T+12 minutes (beyond 5-min window from T+6m -> frequency increments to 3)
    const twelveMinsLater = new Date(sixMinsLater.getTime() + FIVE_MINUTES_MS + 60 * 1000);
    const fourth = await recordTrafficHit({
      ip_address: ip,
      path: '/',
      method: 'GET',
      user_agent: 'Mozilla/5.0',
      metadata: { host: 'mainuddintalukdar.cloud' },
      geo: sampleGeo,
      now: twelveMinsLater,
    });
    expect(fourth.frequency).toBe(3);
    expect(fourth.total_hits).toBe(4);
  });

  it('filters traffic to the last 72 hours and supports Load More pagination (offset + limit)', async () => {
    const now = new Date('2026-11-29T12:00:00.000Z');

    // 1. Old hit from 80 hours ago (should be excluded by 72h filter)
    const eightyHoursAgo = new Date(now.getTime() - 80 * 60 * 60 * 1000);
    await recordTrafficHit({
      ip_address: '101.98.1.1',
      path: '/',
      method: 'GET',
      user_agent: 'Old-Visitor',
      metadata: {},
      now: eightyHoursAgo,
    });

    // 2. Three recent unique IPs within 72 hours
    for (let i = 1; i <= 3; i++) {
      const hitTime = new Date(now.getTime() - i * 60 * 60 * 1000);
      await recordTrafficHit({
        ip_address: `122.56.10.${i}`,
        path: '/',
        method: 'GET',
        user_agent: `Recent-Visitor-${i}`,
        metadata: {},
        now: hitTime,
      });
    }

    // Query page 1 with limit=2
    const page1 = await queryTrafficRecords({ hours: 72, offset: 0, limit: 2, now });
    expect(page1.total).toBe(3);
    expect(page1.records.length).toBe(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.records[0].ip_address).toBe('122.56.10.1');

    // Query page 2 (Load More) with offset=2, limit=2
    const page2 = await queryTrafficRecords({ hours: 72, offset: 2, limit: 2, now });
    expect(page2.total).toBe(3);
    expect(page2.records.length).toBe(1);
    expect(page2.hasMore).toBe(false);
    expect(page2.records[0].ip_address).toBe('122.56.10.3');
  });

  it('protects GET /api/admin/traffic with authentication and returns paginated data when authenticated', async () => {
    await recordTrafficHit({
      ip_address: '203.109.150.25',
      path: '/',
      method: 'GET',
      user_agent: 'Mozilla/5.0',
      metadata: { referer: 'https://google.co.nz' },
      geo: {
        place: 'CBD, Auckland',
        city: 'Auckland',
        region: 'Auckland',
        country: 'New Zealand',
        country_code: 'NZ',
      },
    });

    // Unauthenticated request
    const unauthReq = new Request('http://localhost:4321/api/admin/traffic');
    const unauthRes = await trafficGet({ request: unauthReq } as any);
    expect(unauthRes.status).toBe(401);

    // Authenticated request
    const token = createSessionToken('qmain');
    const authReq = new Request('http://localhost:4321/api/admin/traffic?hours=72&offset=0&limit=10', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const authRes = await trafficGet({ request: authReq } as any);
    expect(authRes.status).toBe(200);

    const json = await authRes.json();
    expect(json.success).toBe(true);
    expect(json.data.length).toBe(1);
    expect(json.data[0].ip_address).toBe('203.109.150.25');
    expect(json.data[0].place).toBe('CBD, Auckland');
    expect(json.data[0].city).toBe('Auckland');
    expect(json.data[0].country).toBe('New Zealand');
    expect(json.pagination.total).toBe(1);
  });
});
