import { NextResponse, after } from 'next/server';
import { integrationAccountId } from '@/lib/integrations/config';
import { handleShopifyOrder } from '@/lib/integrations/handlers';
import { logEvent } from '@/lib/integrations/send';
import { verifyShopifyHmac } from '@/lib/integrations/shopify';

/**
 * POST /api/integrations/shopify
 * Shopify webhook (topic orders/create). Signed with SHOPIFY_WEBHOOK_SECRET
 * (admin-created webhook) or SHOPIFY_CLIENT_SECRET (app webhook).
 */
export async function POST(request: Request) {
  const raw = await request.text();
  if (!verifyShopifyHmac(raw, request.headers.get('x-shopify-hmac-sha256'))) {
    return NextResponse.json({ error: 'invalid signature' }, { status: 401 });
  }

  const topic = request.headers.get('x-shopify-topic') ?? 'unknown';
  const webhookId = request.headers.get('x-shopify-webhook-id');
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 });
  }

  // Shopify wants a 200 within 5s; do the work after responding.
  after(async () => {
    const first = await logEvent(
      'shopify',
      `received ${topic}`,
      { topic, order: body.name ?? body.id },
      webhookId ? `shopify:${webhookId}` : null
    );
    if (!first) return; // retry of a delivery we already handled
    try {
      if (topic !== 'orders/create') {
        await logEvent('shopify', `ignored topic ${topic}`, null);
        return;
      }
      const accountId = await integrationAccountId();
      const outcome = await handleShopifyOrder(accountId, body);
      await logEvent('shopify', outcome, { order: body.name });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[integrations/shopify]', message);
      await logEvent('shopify', `failed: ${message.slice(0, 300)}`, { order: body.name });
    }
  });

  return NextResponse.json({ ok: true });
}
