/**
 * Decides which version of the site a visitor gets.
 *
 * Visitors outside New Zealand get the "international" version: no home address, phone number,
 * city or NZ study details, and the international CV. NZ visitors, local/private addresses
 * (dev, health checks) and search/social crawlers get the full version.
 * If the location lookup fails, the visitor gets the international version (privacy first).
 */
import type { GeoLocationInfo } from './traffic';
import { isPrivateIp } from './traffic';

export const CRAWLER_UA = /googlebot|google-inspectiontool|bingbot|duckduckbot|applebot|yandexbot|linkedinbot|facebookexternalhit|twitterbot|slackbot|discordbot|whatsapp|telegrambot/i;

export function isOverseasVisitor(params: { ip: string; userAgent: string; geo: GeoLocationInfo | null }): boolean {
  const ip = params.ip.replace(/^::ffff:/, '');
  if (!ip || isPrivateIp(ip)) return false;
  if (CRAWLER_UA.test(params.userAgent || '')) return false;
  const cc = (params.geo?.country_code || '').toUpperCase();
  if (cc === 'NZ' || cc === 'LO') return false;
  return true;
}

export const INTERNATIONAL_RESUME = 'Mainuddin_Talukdar_Resume_International.pdf';
