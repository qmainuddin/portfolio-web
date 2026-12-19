import fs from 'node:fs';
import path from 'node:path';
import { getSupabaseClient } from './supabase';

export interface SiteTrafficRecord {
  id: string;
  ip_address: string;
  place: string;
  city: string;
  region: string;
  country: string;
  country_code: string;
  isp?: string;
  timezone?: string;
  latitude?: number | null;
  longitude?: number | null;
  path: string;
  method: string;
  user_agent: string;
  referer?: string | null;
  accept_language?: string | null;
  metadata: Record<string, any>;
  frequency: number;
  total_hits: number;
  first_hit_at: string;
  last_hit_at: string;
}

export interface GeoLocationInfo {
  place: string;
  city: string;
  region: string;
  country: string;
  country_code: string;
  isp?: string;
  /** ip-api: known VPN, proxy or Tor exit */
  proxy?: boolean;
  /** ip-api: hosting / data centre address (where most VPN servers run) */
  hosting?: boolean;
  /** ip-api: mobile network */
  mobile?: boolean;
  timezone?: string;
  latitude?: number | null;
  longitude?: number | null;
}

// 5 minutes in milliseconds
export const FIVE_MINUTES_MS = 5 * 60 * 1000;

// In-memory store for fast test and runtime access
export const mockSiteTraffic: SiteTrafficRecord[] = [];

// Cache for IP geolocation lookups so we don't hit external geo APIs repeatedly for the same IP
const geoCache = new Map<string, GeoLocationInfo>();

function getLocalTrafficFilePath(): string {
  const dataDir = path.resolve(process.cwd(), 'data');
  if (!fs.existsSync(dataDir)) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch {}
  }
  return path.join(dataDir, 'traffic.json');
}

export function readLocalTraffic(): SiteTrafficRecord[] {
  try {
    const filePath = getLocalTrafficFilePath();
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (err) {
    console.warn('[Traffic Storage] Failed to read traffic.json:', err);
  }
  return [];
}

export function writeLocalTraffic(records: SiteTrafficRecord[]): void {
  if (process.env.VITEST || process.env.NODE_ENV === 'test') {
    return;
  }
  try {
    const filePath = getLocalTrafficFilePath();
    // Keep most recent 5000 entries to prevent unbounded file growth
    const trimmed = records.slice(-5000);
    fs.writeFileSync(filePath, JSON.stringify(trimmed, null, 2), 'utf-8');
  } catch (err) {
    console.warn('[Traffic Storage] Failed to write traffic.json:', err);
  }
}

/**
 * Extracts client IP address from standard reverse-proxy and CDN headers.
 */
export function extractClientIp(request: Request, clientAddress?: string): string {
  const headers = request.headers;
  const cfIp = headers.get('cf-connecting-ip');
  if (cfIp) return cfIp.trim();

  const realIp = headers.get('x-real-ip');
  if (realIp) return realIp.trim();

  const forwardedFor = headers.get('x-forwarded-for');
  if (forwardedFor) {
    const firstIp = forwardedFor.split(',')[0].trim();
    if (firstIp) return firstIp;
  }

  if (clientAddress) return clientAddress.trim();
  return '127.0.0.1';
}

/**
 * Extracts all request metadata (headers, URL params, device hints) into a structured JSON object.
 */
export function extractRequestMetadata(request: Request): Record<string, any> {
  const headersObj: Record<string, string> = {};
  const sensitiveHeaders = new Set(['cookie', 'authorization', 'proxy-authorization']);

  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (!sensitiveHeaders.has(lower)) {
      headersObj[lower] = value;
    }
  });

  let urlObj: URL | null = null;
  try {
    urlObj = new URL(request.url);
  } catch {}

  return {
    url: request.url,
    host: headersObj['host'] || urlObj?.host || 'unknown',
    protocol: headersObj['x-forwarded-proto'] || urlObj?.protocol?.replace(':', '') || 'http',
    query: urlObj ? Object.fromEntries(urlObj.searchParams.entries()) : {},
    sec_ch_ua: headersObj['sec-ch-ua'] || null,
    sec_ch_ua_platform: headersObj['sec-ch-ua-platform'] || null,
    sec_ch_ua_mobile: headersObj['sec-ch-ua-mobile'] || null,
    sec_fetch_site: headersObj['sec-fetch-site'] || null,
    sec_fetch_mode: headersObj['sec-fetch-mode'] || null,
    headers: headersObj,
  };
}

/**
 * Checks if an IP address is private/loopback.
 */
export function isPrivateIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/, '');
  return (
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean === 'localhost' ||
    clean.startsWith('10.') ||
    clean.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(clean)
  );
}

/**
 * Resolves IP address to location details (place/suburb/district, city, region, country).
 */
export async function resolveIpGeoLocation(ip: string, request?: Request): Promise<GeoLocationInfo> {
  const cleanIp = ip.replace(/^::ffff:/, '');

  if (geoCache.has(cleanIp)) {
    return geoCache.get(cleanIp)!;
  }

  // 1. Check if reverse proxy / CDN headers already carry location data
  if (request) {
    const cfCity = request.headers.get('cf-ipcity') || request.headers.get('x-Vercel-ip-city');
    const cfCountry = request.headers.get('cf-ipcountry') || request.headers.get('x-vercel-ip-country');
    const cfRegion = request.headers.get('cf-region') || request.headers.get('x-vercel-ip-country-region');
    if (cfCity || cfCountry) {
      const info: GeoLocationInfo = {
        place: cfRegion || cfCity || 'Metro Area',
        city: cfCity || 'Unknown City',
        region: cfRegion || cfCity || 'Unknown Region',
        country: cfCountry || 'Unknown Country',
        country_code: cfCountry || 'XX',
      };
      geoCache.set(cleanIp, info);
      return info;
    }
  }

  // 2. Private/Localhost IP fallback
  if (isPrivateIp(cleanIp) || process.env.VITEST || process.env.NODE_ENV === 'test') {
    const localInfo: GeoLocationInfo = {
      place: 'Local Network / Internal',
      city: 'Localhost',
      region: 'Internal Loopback',
      country: 'Local Network',
      country_code: 'LO',
      isp: 'Internal Network',
      timezone: 'UTC',
    };
    return localInfo;
  }

  // 3. Query public IP geolocation service (ip-api.com with district field or ipwho.is fallback)
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);
    const res = await fetch(
      `http://ip-api.com/json/${encodeURIComponent(cleanIp)}?fields=status,country,countryCode,regionName,city,district,zip,lat,lon,timezone,isp,org,proxy,hosting,mobile`,
      { signal: controller.signal }
    );
    clearTimeout(timeout);

    if (res.ok) {
      const data = await res.json();
      if (data && data.status === 'success') {
        const placeParts = [data.district, data.regionName].filter(Boolean);
        const info: GeoLocationInfo = {
          place: data.district || data.regionName || data.city || 'Central Area',
          city: data.city || 'Unknown City',
          region: data.regionName || data.city || 'Unknown Region',
          country: data.country || 'Unknown Country',
          country_code: data.countryCode || 'XX',
          isp: data.isp || data.org || undefined,
          timezone: data.timezone || undefined,
          proxy: data.proxy === true,
          hosting: data.hosting === true,
          mobile: data.mobile === true,
          latitude: typeof data.lat === 'number' ? data.lat : null,
          longitude: typeof data.lon === 'number' ? data.lon : null,
        };
        if (placeParts.length > 0 && data.district) {
          info.place = `${data.district}, ${data.regionName || data.city}`;
        }
        geoCache.set(cleanIp, info);
        return info;
      }
    }
  } catch {}

  // Fallback to ipwho.is over HTTPS
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(cleanIp)}`, {
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (res.ok) {
      const data = await res.json();
      if (data && data.success) {
        const info: GeoLocationInfo = {
          place: data.region || data.city || 'Metro Area',
          city: data.city || 'Unknown City',
          region: data.region || 'Unknown Region',
          country: data.country || 'Unknown Country',
          country_code: data.country_code || 'XX',
          isp: data.connection?.isp || data.connection?.org || undefined,
          timezone: data.timezone?.id || undefined,
          latitude: typeof data.latitude === 'number' ? data.latitude : null,
          longitude: typeof data.longitude === 'number' ? data.longitude : null,
        };
        geoCache.set(cleanIp, info);
        return info;
      }
    }
  } catch {}

  const fallback: GeoLocationInfo = {
    place: 'Unresolved Area',
    city: 'Unknown City',
    region: 'Unknown Region',
    country: 'Unknown Country',
    country_code: 'XX',
  };
  return fallback;
}

/**
 * Determines whether a request path should be tracked as visitor traffic.
 * Skips internal static build chunks, favicons, and admin API polling to keep traffic logs clean.
 */
export function shouldTrackRequestPath(pathname: string): boolean {
  if (!pathname) return false;
  if (
    pathname.startsWith('/_astro/') ||
    pathname.startsWith('/api/admin/') ||
    pathname.startsWith('/api/health') ||
    pathname.startsWith('/api/track') ||
    pathname.startsWith('/favicon') ||
    pathname.match(/\.(css|js|map|ico|png|jpg|jpeg|svg|webp|woff|woff2|ttf)$/i)
  ) {
    return false;
  }
  return true;
}

/**
 * Records an inbound server hit.
 * Rule: If the same IP hits multiple times:
 * - Only increment `frequency` when the new hit occurs BEYOND a 5-minute timeframe from `last_hit_at`.
 * - Always update `last_hit_at`, `total_hits`, latest `path`, and `metadata`.
 */
export async function recordTrafficHit(params: {
  ip_address: string;
  path: string;
  method: string;
  user_agent: string;
  referer?: string | null;
  accept_language?: string | null;
  metadata: Record<string, any>;
  geo?: GeoLocationInfo;
  now?: Date;
}): Promise<SiteTrafficRecord> {
  const nowDate = params.now || new Date();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();
  const cleanIp = params.ip_address.replace(/^::ffff:/, '').trim() || '127.0.0.1';

  const geo: GeoLocationInfo = params.geo || (await resolveIpGeoLocation(cleanIp));

  // Sync memory store with disk if memory is empty in non-test mode
  if (mockSiteTraffic.length === 0 && !process.env.VITEST && process.env.NODE_ENV !== 'test') {
    const diskRecords = readLocalTraffic();
    if (diskRecords.length > 0) {
      mockSiteTraffic.push(...diskRecords);
    }
  }

  // Check if this IP already exists in memory/local records
  const existingIndex = mockSiteTraffic.findIndex(r => r.ip_address === cleanIp);
  let updatedRecord: SiteTrafficRecord;

  if (existingIndex !== -1) {
    const existing = mockSiteTraffic[existingIndex];
    const lastHitMs = new Date(existing.last_hit_at).getTime();
    const elapsedMs = nowMs - (isNaN(lastHitMs) ? 0 : lastHitMs);

    // Increment frequency ONLY if the hit is beyond the 5-minute (300,000 ms) timeframe
    const shouldIncrementFrequency = elapsedMs >= FIVE_MINUTES_MS;
    const newFrequency = shouldIncrementFrequency ? (existing.frequency || 1) + 1 : existing.frequency || 1;

    updatedRecord = {
      ...existing,
      place: geo.place || existing.place,
      city: geo.city || existing.city,
      region: geo.region || existing.region,
      country: geo.country || existing.country,
      country_code: geo.country_code || existing.country_code,
      isp: geo.isp || existing.isp,
      timezone: geo.timezone || existing.timezone,
      latitude: geo.latitude ?? existing.latitude,
      longitude: geo.longitude ?? existing.longitude,
      path: params.path,
      method: params.method,
      user_agent: params.user_agent || existing.user_agent,
      referer: params.referer ?? existing.referer,
      accept_language: params.accept_language ?? existing.accept_language,
      metadata: {
        ...existing.metadata,
        ...params.metadata,
        recent_paths: Array.from(new Set([params.path, ...(existing.metadata?.recent_paths || [])])).slice(0, 10),
      },
      frequency: newFrequency,
      total_hits: (existing.total_hits || 1) + 1,
      // Update reference timestamp when frequency increments or initial hit
      last_hit_at: shouldIncrementFrequency ? nowIso : existing.last_hit_at,
    };

    // Also track the raw latest hit timestamp in metadata even within 5-min window
    updatedRecord.metadata.latest_activity_at = nowIso;

    mockSiteTraffic[existingIndex] = updatedRecord;
  } else {
    updatedRecord = {
      id: `traffic-${nowMs}-${Math.random().toString(36).substring(2, 8)}`,
      ip_address: cleanIp,
      place: geo.place,
      city: geo.city,
      region: geo.region,
      country: geo.country,
      country_code: geo.country_code,
      isp: geo.isp,
      timezone: geo.timezone,
      latitude: geo.latitude ?? null,
      longitude: geo.longitude ?? null,
      path: params.path,
      method: params.method,
      user_agent: params.user_agent,
      referer: params.referer || null,
      accept_language: params.accept_language || null,
      metadata: {
        ...params.metadata,
        recent_paths: [params.path],
        latest_activity_at: nowIso,
      },
      frequency: 1,
      total_hits: 1,
      first_hit_at: nowIso,
      last_hit_at: nowIso,
    };
    mockSiteTraffic.push(updatedRecord);
  }

  writeLocalTraffic(mockSiteTraffic);

  // Persist to Supabase `site_traffic` table if configured
  const supabase = getSupabaseClient();
  if (supabase) {
    try {
      const { data: existingRow, error: selectErr } = await supabase
        .from('site_traffic')
        .select('*')
        .eq('ip_address', cleanIp)
        .order('last_hit_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!selectErr && existingRow) {
        const dbLastHitMs = new Date(existingRow.last_hit_at).getTime();
        const elapsedDbMs = nowMs - (isNaN(dbLastHitMs) ? 0 : dbLastHitMs);
        const incFreq = elapsedDbMs >= FIVE_MINUTES_MS;
        const nextFreq = incFreq ? (existingRow.frequency || 1) + 1 : existingRow.frequency || 1;

        await supabase
          .from('site_traffic')
          .update({
            place: updatedRecord.place,
            city: updatedRecord.city,
            region: updatedRecord.region,
            country: updatedRecord.country,
            country_code: updatedRecord.country_code,
            isp: updatedRecord.isp || null,
            timezone: updatedRecord.timezone || null,
            path: updatedRecord.path,
            method: updatedRecord.method,
            user_agent: updatedRecord.user_agent,
            referer: updatedRecord.referer,
            accept_language: updatedRecord.accept_language,
            metadata: updatedRecord.metadata,
            frequency: nextFreq,
            total_hits: (existingRow.total_hits || 1) + 1,
            last_hit_at: incFreq ? nowIso : existingRow.last_hit_at,
          })
          .eq('id', existingRow.id);
      } else if (!selectErr) {
        await supabase.from('site_traffic').insert([
          {
            ip_address: updatedRecord.ip_address,
            place: updatedRecord.place,
            city: updatedRecord.city,
            region: updatedRecord.region,
            country: updatedRecord.country,
            country_code: updatedRecord.country_code,
            isp: updatedRecord.isp || null,
            timezone: updatedRecord.timezone || null,
            latitude: updatedRecord.latitude,
            longitude: updatedRecord.longitude,
            path: updatedRecord.path,
            method: updatedRecord.method,
            user_agent: updatedRecord.user_agent,
            referer: updatedRecord.referer,
            accept_language: updatedRecord.accept_language,
            metadata: updatedRecord.metadata,
            frequency: updatedRecord.frequency,
            total_hits: updatedRecord.total_hits,
            first_hit_at: updatedRecord.first_hit_at,
            last_hit_at: updatedRecord.last_hit_at,
          },
        ]);
      }
    } catch (err) {
      console.warn('[Supabase Traffic Warning] Falling back to local storage:', err);
    }
  }

  return updatedRecord;
}

/**
 * Queries site traffic records with time window filtering (default 72 hours) and pagination (offset + limit).
 */
export async function queryTrafficRecords(options: {
  hours?: number;
  offset?: number;
  limit?: number;
  search?: string;
  now?: Date;
} = {}): Promise<{
  records: SiteTrafficRecord[];
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number;
  hours: number;
  source: 'supabase' | 'local';
}> {
  const hours = options.hours && options.hours > 0 ? options.hours : 72;
  const offset = options.offset && options.offset >= 0 ? options.offset : 0;
  const limit = options.limit && options.limit > 0 ? Math.min(options.limit, 100) : 20;
  const search = (options.search || '').trim().toLowerCase();
  const nowMs = (options.now || new Date()).getTime();
  const cutoffDate = new Date(nowMs - hours * 60 * 60 * 1000);
  const cutoffIso = cutoffDate.toISOString();

  const supabase = getSupabaseClient();
  if (supabase) {
    try {
      let query = supabase
        .from('site_traffic')
        .select('*', { count: 'exact' })
        .gte('last_hit_at', cutoffIso)
        .order('last_hit_at', { ascending: false })
        .range(offset, offset + limit - 1);

      if (search) {
        query = query.or(
          `ip_address.ilike.%${search}%,city.ilike.%${search}%,country.ilike.%${search}%,place.ilike.%${search}%,path.ilike.%${search}%`
        );
      }

      const { data, error, count } = await query;
      if (!error && data && data.length > 0) {
        const total = typeof count === 'number' ? count : data.length;
        return {
          records: data as SiteTrafficRecord[],
          total,
          hasMore: offset + data.length < total,
          offset,
          limit,
          hours,
          source: 'supabase',
        };
      }
    } catch (err) {
      console.warn('[Traffic Query] Supabase query failed, falling back to local store:', err);
    }
  }

  // Fallback to local disk / memory store
  let sourceList: SiteTrafficRecord[] = [];
  if (process.env.VITEST || process.env.NODE_ENV === 'test') {
    sourceList = [...mockSiteTraffic];
  } else {
    const diskList = readLocalTraffic();
    sourceList = diskList.length >= mockSiteTraffic.length ? diskList : [...mockSiteTraffic];
  }

  const cutoffMs = cutoffDate.getTime();
  let filtered = sourceList.filter(r => {
    const latestStr = r.metadata?.latest_activity_at || r.last_hit_at;
    const hitMs = new Date(latestStr).getTime();
    return !isNaN(hitMs) && hitMs >= cutoffMs;
  });

  if (search) {
    filtered = filtered.filter(
      r =>
        r.ip_address?.toLowerCase().includes(search) ||
        r.place?.toLowerCase().includes(search) ||
        r.city?.toLowerCase().includes(search) ||
        r.region?.toLowerCase().includes(search) ||
        r.country?.toLowerCase().includes(search) ||
        r.path?.toLowerCase().includes(search) ||
        r.user_agent?.toLowerCase().includes(search)
    );
  }

  // Sort newest first
  filtered.sort((a, b) => {
    const timeA = new Date(a.metadata?.latest_activity_at || a.last_hit_at).getTime();
    const timeB = new Date(b.metadata?.latest_activity_at || b.last_hit_at).getTime();
    return timeB - timeA;
  });

  const total = filtered.length;
  const paginated = filtered.slice(offset, offset + limit);

  return {
    records: paginated,
    total,
    hasMore: offset + paginated.length < total,
    offset,
    limit,
    hours,
    source: 'local',
  };
}
