import { maybeSendDigest, saveNow, type Mailer } from './visitors';
import { flush as flushSupabase } from './visitor-db';
import { sendOwnerNotification } from './email';

export const ownerMailer: Mailer = { send: sendOwnerNotification };

const CHECK_EVERY_MS = 5 * 60 * 1000;
let started = false;

/** Starts the 4-hourly overseas visitor report loop once per process. Safe to call on every request. */
export function ensureVisitorReportScheduler(): void {
  if (started || process.env.VITEST || process.env.NODE_ENV === 'test') return;
  started = true;
  const tick = () => {
    void flushSupabase();
    maybeSendDigest(ownerMailer)
      .then(result => {
        if (result === 'sent' || result === 'failed') console.info(`[Visitors] 4-hourly report: ${result}`);
      })
      .catch(err => console.warn('[Visitors] report error:', err));
  };
  setInterval(tick, CHECK_EVERY_MS).unref();
  setTimeout(tick, 30 * 1000).unref();
  const flush = () => {
    saveNow().finally(() => process.exit(0));
  };
  process.once('SIGTERM', flush);
  process.once('SIGINT', flush);
}
