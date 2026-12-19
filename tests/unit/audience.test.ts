import { describe, it, expect } from 'vitest';
import { isOverseasVisitor } from '@/lib/audience';
import type { GeoLocationInfo } from '@/lib/traffic';

const geo = (country_code: string): GeoLocationInfo => ({ place: 'x', city: 'x', region: 'x', country: 'x', country_code });
const UA = 'Mozilla/5.0 (Macintosh) Safari/605';

describe('audience (NZ vs international version)', () => {
  it('treats NZ visitors, local addresses and crawlers as the full NZ version', () => {
    expect(isOverseasVisitor({ ip: '122.56.56.1', userAgent: UA, geo: geo('NZ') })).toBe(false);
    expect(isOverseasVisitor({ ip: '127.0.0.1', userAgent: UA, geo: null })).toBe(false);
    expect(isOverseasVisitor({ ip: '66.249.66.1', userAgent: 'Googlebot/2.1', geo: geo('US') })).toBe(false);
  });

  it('treats everyone else as overseas, including failed lookups', () => {
    expect(isOverseasVisitor({ ip: '101.160.0.1', userAgent: UA, geo: geo('AU') })).toBe(true);
    expect(isOverseasVisitor({ ip: '101.160.0.1', userAgent: UA, geo: null })).toBe(true);
  });
});
