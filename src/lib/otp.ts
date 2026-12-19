/**
 * One-time sign-in codes for the private admin area. Codes are 6 digits, emailed to the owner,
 * valid for 10 minutes, single use, and locked after 5 wrong tries. Only hashes are kept.
 */
import crypto from 'node:crypto';

export const CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_ATTEMPTS = 5;
const PER_IP_LIMIT = 3; // codes per IP per 15 minutes
const GLOBAL_LIMIT = 10; // codes per hour overall

interface Challenge {
  hash: string;
  expiresAt: number;
  attempts: number;
  ip: string;
}

const challenges = new Map<string, Challenge>();
const ipRequests = new Map<string, number[]>();
let globalRequests: number[] = [];
export let lastCodeForTests: string | null = null;

function hash(code: string, id: string): string {
  return crypto.createHash('sha256').update(`${id}:${code}`).digest('hex');
}

function prune(now: number): void {
  for (const [id, c] of challenges) if (c.expiresAt < now) challenges.delete(id);
  globalRequests = globalRequests.filter(t => now - t < 60 * 60 * 1000);
  for (const [ip, list] of ipRequests) {
    const kept = list.filter(t => now - t < 15 * 60 * 1000);
    if (kept.length) ipRequests.set(ip, kept);
    else ipRequests.delete(ip);
  }
}

export function createChallenge(ip: string, now = Date.now()): { ok: true; challengeId: string; code: string } | { ok: false; error: string } {
  prune(now);
  const mine = ipRequests.get(ip) || [];
  if (mine.length >= PER_IP_LIMIT) return { ok: false, error: 'Too many code requests. Try again in 15 minutes.' };
  if (globalRequests.length >= GLOBAL_LIMIT) return { ok: false, error: 'Too many code requests. Try again later.' };
  mine.push(now);
  ipRequests.set(ip, mine);
  globalRequests.push(now);

  const challengeId = crypto.randomBytes(16).toString('hex');
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  challenges.set(challengeId, { hash: hash(code, challengeId), expiresAt: now + CODE_TTL_MS, attempts: 0, ip });
  if (process.env.VITEST) lastCodeForTests = code;
  return { ok: true, challengeId, code };
}

export type VerifyResult = { ok: true } | { ok: false; error: string; locked?: boolean };

export function verifyChallenge(challengeId: string, code: string, now = Date.now()): VerifyResult {
  prune(now);
  const c = challenges.get(challengeId);
  if (!c) return { ok: false, error: 'This code has expired. Request a new one.' };
  c.attempts += 1;
  const given = Buffer.from(hash(String(code).trim(), challengeId));
  const expected = Buffer.from(c.hash);
  if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) {
    challenges.delete(challengeId);
    return { ok: true };
  }
  if (c.attempts >= MAX_ATTEMPTS) {
    challenges.delete(challengeId);
    return { ok: false, error: 'Too many wrong codes. Request a new one.', locked: true };
  }
  return { ok: false, error: `Wrong code. ${MAX_ATTEMPTS - c.attempts} tries left.` };
}

export function resetOtpForTests(): void {
  challenges.clear();
  ipRequests.clear();
  globalRequests = [];
  lastCodeForTests = null;
}
