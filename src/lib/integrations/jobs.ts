// Delayed integration sends (cart reminders, review requests), drained
// by GET /api/integrations/cron on a schedule.

import { supabaseAdmin } from '@/lib/automations/admin-client';
import { TEMPLATES } from './config';
import { sendTemplateToPhone } from './send';
import { judgemeConfigured } from './reviews';

export interface ScheduleArgs {
  accountId: string;
  kind: string;
  dedupeKey: string;
  phone: string;
  runAt: Date;
  data: Record<string, unknown>;
}

/** Idempotent: a second call with the same dedupe key is a no-op. */
export async function scheduleJob(args: ScheduleArgs): Promise<boolean> {
  const { error } = await supabaseAdmin().from('integration_jobs').insert({
    account_id: args.accountId,
    kind: args.kind,
    dedupe_key: args.dedupeKey,
    phone: args.phone,
    run_at: args.runAt.toISOString(),
    data: args.data,
  });
  if (error && error.code === '23505') return false;
  if (error) throw new Error(`scheduleJob failed: ${error.message}`);
  return true;
}

/** Stop pending cart reminders for this phone (they just ordered). */
export async function cancelCartJobs(phone: string): Promise<number> {
  const { data, error } = await supabaseAdmin()
    .from('integration_jobs')
    .update({ status: 'cancelled', last_error: 'order placed', updated_at: new Date().toISOString() })
    .eq('phone', phone)
    .eq('status', 'pending')
    .like('kind', 'cart_reminder_%')
    .select('id');
  if (error) console.error('[integrations] cancelCartJobs:', error.message);
  return data?.length ?? 0;
}

type JobRow = {
  id: string;
  account_id: string;
  kind: string;
  phone: string;
  data: Record<string, unknown>;
  attempts: number;
  created_at: string;
};

async function orderedSince(phone: string, since: string): Promise<boolean> {
  const { data } = await supabaseAdmin()
    .from('integration_orders')
    .select('id')
    .eq('phone', phone)
    .gte('created_at', since)
    .limit(1);
  return !!data && data.length > 0;
}

async function runJob(job: JobRow): Promise<'sent' | 'cancelled'> {
  const d = job.data as Record<string, string>;
  if (job.kind.startsWith('cart_reminder_')) {
    if (await orderedSince(job.phone, job.created_at)) return 'cancelled';
    const n = job.kind.slice(-1);
    const template = n === '1' ? TEMPLATES.cart1 : n === '2' ? TEMPLATES.cart2 : TEMPLATES.cart3;
    await sendTemplateToPhone({
      accountId: job.account_id,
      phone: job.phone,
      name: d.firstName,
      template,
      body: [d.firstName, d.items],
      buttons: { 0: d.linkSuffix || 'cart' },
    });
    return 'sent';
  }
  if (job.kind === 'review_request') {
    const orderNo = String(d.orderNumber).replace(/^#/, '');
    // Star rating in WhatsApp → Judge.me (falls back to the link template
    // if Judge.me isn't configured).
    if (judgemeConfigured()) {
      await sendTemplateToPhone({
        accountId: job.account_id,
        phone: job.phone,
        name: d.name,
        template: TEMPLATES.reviewRating,
        body: [d.name, d.orderNumber],
        buttons: Object.fromEntries([5, 4, 3, 2, 1].map((n, i) => [i, `sx:rate${n}:${orderNo}`])),
      });
    } else {
      await sendTemplateToPhone({
        accountId: job.account_id,
        phone: job.phone,
        name: d.name,
        template: TEMPLATES.review,
        body: [d.name, d.orderNumber],
        buttons: { 0: d.reviewPath },
      });
    }
    return 'sent';
  }
  throw new Error(`unknown job kind ${job.kind}`);
}

/** Keep the logs small: events 30 days, finished jobs 60 days. */
export async function pruneOldRows(): Promise<void> {
  const db = supabaseAdmin();
  const days = (n: number) => new Date(Date.now() - n * 24 * 3600 * 1000).toISOString();
  await db.from('integration_events').delete().lt('created_at', days(30));
  await db
    .from('integration_jobs')
    .delete()
    .in('status', ['sent', 'cancelled', 'failed'])
    .lt('updated_at', days(60));
}

export async function runDueJobs(limit = 25): Promise<{ sent: number; cancelled: number; failed: number }> {
  const db = supabaseAdmin();
  const now = new Date().toISOString();
  // Re-queue jobs stuck in "running" (crashed worker) after 10 minutes.
  await db
    .from('integration_jobs')
    .update({ status: 'pending' })
    .eq('status', 'running')
    .lt('updated_at', new Date(Date.now() - 10 * 60_000).toISOString());

  const { data: due, error } = await db
    .from('integration_jobs')
    .select('id, account_id, kind, phone, data, attempts, created_at')
    .eq('status', 'pending')
    .lte('run_at', now)
    .order('run_at', { ascending: true })
    .limit(limit);
  if (error) throw new Error(error.message);

  const tally = { sent: 0, cancelled: 0, failed: 0 };
  for (const job of (due ?? []) as JobRow[]) {
    // Claim: only one runner wins the pending → running flip.
    const { data: claimed } = await db
      .from('integration_jobs')
      .update({ status: 'running', updated_at: new Date().toISOString() })
      .eq('id', job.id)
      .eq('status', 'pending')
      .select('id');
    if (!claimed || claimed.length === 0) continue;
    try {
      const result = await runJob(job);
      await db
        .from('integration_jobs')
        .update({ status: result, attempts: job.attempts + 1, updated_at: new Date().toISOString() })
        .eq('id', job.id);
      tally[result] += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const attempts = job.attempts + 1;
      await db
        .from('integration_jobs')
        .update({
          // Retry twice, 15 min apart, then give up.
          status: attempts >= 3 ? 'failed' : 'pending',
          run_at: new Date(Date.now() + 15 * 60_000).toISOString(),
          attempts,
          last_error: message.slice(0, 500),
          updated_at: new Date().toISOString(),
        })
        .eq('id', job.id);
      tally.failed += 1;
      console.error('[integrations] job failed', job.kind, message);
    }
  }
  return tally;
}
