import { describe, it, expect, afterEach } from 'vitest';
import { shouldBlockVpn, blockedResponse } from '@/lib/vpn-block';
import type { GeoLocationInfo } from '@/lib/traffic';

const geo = (over: Partial<GeoLocationInfo>): GeoLocationInfo => ({ place: 'x', city: 'x', region: 'x', country: 'X', country_code: 'XX', ...over });
const UA = 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0';

describe('VPN blocking', () => {
  afterEach(() => {
    delete process.env.BLOCK_VPN;
    delete process.env.BLOCK_VPN_ALLOW_IPS;
  });

  it('blocks IPs flagged as VPN / proxy / Tor', () => {
    expect(shouldBlockVpn({ ip: '8.8.8.8', path: '/', userAgent: UA, geo: geo({ proxy: true }) })).toBe(true);
    expect(shouldBlockVpn({ ip: '8.8.8.8', path: '/api/request-resume', userAgent: UA, geo: geo({ proxy: true }) })).toBe(true);
  });

  it('allows data-centre-only IPs, unknown lookups, private IPs and health checks', () => {
    expect(shouldBlockVpn({ ip: '8.8.8.8', path: '/', userAgent: UA, geo: geo({ proxy: false, hosting: true }) })).toBe(false);
    expect(shouldBlockVpn({ ip: '8.8.8.8', path: '/', userAgent: UA, geo: null })).toBe(false);
    expect(shouldBlockVpn({ ip: '10.0.0.5', path: '/', userAgent: UA, geo: geo({ proxy: true }) })).toBe(false);
    expect(shouldBlockVpn({ ip: '8.8.8.8', path: '/api/health', userAgent: UA, geo: geo({ proxy: true }) })).toBe(false);
  });

  it('lets search and social crawlers through', () => {
    expect(shouldBlockVpn({ ip: '66.249.66.1', path: '/', userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1)', geo: geo({ proxy: true }) })).toBe(false);
    expect(shouldBlockVpn({ ip: '1.2.3.4', path: '/', userAgent: 'LinkedInBot/1.0', geo: geo({ proxy: true }) })).toBe(false);
  });

  it('honours BLOCK_VPN=false and the allow list', () => {
    process.env.BLOCK_VPN = 'false';
    expect(shouldBlockVpn({ ip: '8.8.8.8', path: '/', userAgent: UA, geo: geo({ proxy: true }) })).toBe(false);
    delete process.env.BLOCK_VPN;
    process.env.BLOCK_VPN_ALLOW_IPS = '8.8.8.8, 1.1.1.1';
    expect(shouldBlockVpn({ ip: '8.8.8.8', path: '/', userAgent: UA, geo: geo({ proxy: true }) })).toBe(false);
  });

  it('returns a 403 page or JSON', async () => {
    expect(blockedResponse(false).status).toBe(403);
    expect(await blockedResponse(false).text()).toContain('turn off your VPN');
    expect((await blockedResponse(true).json()).code).toBe('VPN_BLOCKED');
  });
});
