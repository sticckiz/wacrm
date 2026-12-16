import { NextResponse } from 'next/server';
import { tokenMatches } from '@/lib/integrations/config';
import { shopifyAdminConfigured, shopName, shopifyOrderByNumber } from '@/lib/integrations/shopify';
import { apiToken } from '@/lib/integrations/shiprocket';

/**
 * GET /api/integrations/health?token=<INTEGRATIONS_TOKEN>
 * Shows which integration settings are present (never their values)
 * and checks the Shopify Admin API connection.
 */
export async function GET(request: Request) {
  const supplied = new URL(request.url).searchParams.get('token');
  if (!tokenMatches(supplied)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const env = {
    SHOPIFY_SHOP_DOMAIN: !!process.env.SHOPIFY_SHOP_DOMAIN,
    SHOPIFY_WEBHOOK_SECRET: !!process.env.SHOPIFY_WEBHOOK_SECRET,
    SHOPIFY_CLIENT_ID: !!process.env.SHOPIFY_CLIENT_ID,
    SHOPIFY_CLIENT_SECRET: !!process.env.SHOPIFY_CLIENT_SECRET,
    SHIPROCKET_API: !!process.env.SHIPROCKET_API_EMAIL && !!process.env.SHIPROCKET_API_PASSWORD,
    JUDGEME_API_TOKEN: !!process.env.JUDGEME_API_TOKEN,
  };
  let shopify: string;
  if (!shopifyAdminConfigured()) {
    shopify = 'not configured';
  } else {
    try {
      shopify = `ok: ${await shopName()}`;
      const probe = new URL(request.url).searchParams.get('order');
      if (probe) {
        const o = await shopifyOrderByNumber(probe);
        shopify += o
          ? ` | order ${probe}: phone ${o.phone ? 'yes' : 'NO'}, email ${o.email ? 'yes' : 'NO'}, name ${o.firstName ? 'yes' : 'NO'}`
          : ` | order ${probe}: not found`;
      }
    } catch (err) {
      shopify = `error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  let judgeme = 'not configured';
  if (process.env.JUDGEME_API_TOKEN && process.env.SHOPIFY_SHOP_DOMAIN) {
    try {
      const res = await fetch(
        `https://judge.me/api/v1/reviews?per_page=1&api_token=${encodeURIComponent(process.env.JUDGEME_API_TOKEN)}&shop_domain=${encodeURIComponent(process.env.SHOPIFY_SHOP_DOMAIN)}`
      );
      judgeme = res.ok ? 'ok' : `error: HTTP ${res.status}`;
    } catch (err) {
      judgeme = `error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  let shiprocket = 'not configured';
  if (env.SHIPROCKET_API) {
    try {
      shiprocket = (await apiToken()) ? 'ok' : 'error: login failed (check email/password)';
    } catch (err) {
      shiprocket = `error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return NextResponse.json({ env, shopify, judgeme, shiprocket });
}
