import { NextResponse, after } from 'next/server';
import { integrationAccountId, tokenMatches } from '@/lib/integrations/config';
import { handleTracking } from '@/lib/integrations/handlers';
import { logEvent } from '@/lib/integrations/send';
import { parseTracking } from '@/lib/integrations/shiprocket';

/**
 * POST /api/integrations/logistics/<INTEGRATIONS_TOKEN>
 * Shiprocket tracking webhook (Settings → API → Webhooks). The path is
 * deliberately free of the word "shiprocket" — Shiprocket rejects
 * webhook URLs containing its own brand names. Shiprocket can also send
 * the token as the `x-api-key` header.
 */
export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!tokenMatches(token) && !tokenMatches(request.headers.get('x-api-key'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    // Shiprocket's "test webhook" button may post an empty body.
    return NextResponse.json({ ok: true });
  }

  after(async () => {
    const update = parseTracking(body);
    if (!update) {
      await logEvent('logistics', 'unparsed payload', body);
      return;
    }
    try {
      const accountId = await integrationAccountId();
      const outcome = await handleTracking(accountId, update);
      await logEvent('logistics', outcome, body);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[integrations/logistics]', message);
      await logEvent('logistics', `failed: ${message.slice(0, 300)}`, body);
    }
  });

  return NextResponse.json({ ok: true });
}

// Shiprocket pings the URL when you save it.
export async function GET() {
  return NextResponse.json({ ok: true });
}
