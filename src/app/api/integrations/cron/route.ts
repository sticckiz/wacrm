import { NextResponse } from 'next/server';
import { tokenMatches } from '@/lib/integrations/config';
import { pruneOldRows, runDueJobs } from '@/lib/integrations/jobs';

/**
 * GET /api/integrations/cron?token=<INTEGRATIONS_TOKEN>
 * Sends due cart reminders and review requests. Hit it every 5 minutes
 * from an external scheduler (e.g. cron-job.org).
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const supplied = url.searchParams.get('token') ?? request.headers.get('x-api-key');
  if (!tokenMatches(supplied)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const result = await runDueJobs();
    // Once an hour is plenty for housekeeping.
    if (new Date().getUTCMinutes() < 5) await pruneOldRows().catch(() => undefined);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
