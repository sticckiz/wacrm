import { NextResponse, after } from 'next/server';
import { parseAbandonedCart } from '@/lib/integrations/cart';
import { integrationAccountId, tokenMatches } from '@/lib/integrations/config';
import { handleAbandonedCart } from '@/lib/integrations/handlers';
import { logEvent } from '@/lib/integrations/send';

/**
 * POST /api/integrations/checkout/<INTEGRATIONS_TOKEN>
 * Shiprocket Checkout (Fastrr) "Abandon Cart" webhook. The token can be
 * in the path or sent as an `x-api-key` header from the Fastrr dashboard.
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
    return NextResponse.json({ ok: true });
  }

  after(async () => {
    const parsed = parseAbandonedCart(body);
    if (!parsed.ok) {
      await logEvent('checkout', `skipped: ${parsed.reason}`, body);
      return;
    }
    try {
      const accountId = await integrationAccountId();
      const outcome = await handleAbandonedCart(accountId, parsed.cart);
      await logEvent('checkout', outcome, body);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[integrations/checkout]', message);
      await logEvent('checkout', `failed: ${message.slice(0, 300)}`, body);
    }
  });

  return NextResponse.json({ ok: true });
}

export async function GET() {
  return NextResponse.json({ ok: true });
}
