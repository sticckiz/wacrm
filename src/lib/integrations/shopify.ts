// Shopify: webhook signature check + a small Admin GraphQL client.
//
// Env:
//   SHOPIFY_SHOP_DOMAIN     e.g. sticckiz.myshopify.com
//   SHOPIFY_WEBHOOK_SECRET  signing key shown under Settings → Notifications
//                           → Webhooks (for webhooks created in the admin)
//   SHOPIFY_CLIENT_ID /     Dev Dashboard app installed on the store
//   SHOPIFY_CLIENT_SECRET   (scopes: read_orders, write_orders, read_products).
//                           The client secret also signs webhooks the app
//                           itself subscribes to.
//   SHOPIFY_ADMIN_TOKEN     optional: a static Admin API token instead of
//                           client credentials.

import { createHmac, timingSafeEqual } from 'node:crypto';

const API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-10';

export function verifyShopifyHmac(rawBody: string, header: string | null): boolean {
  if (!header) return false;
  const secrets = [process.env.SHOPIFY_WEBHOOK_SECRET, process.env.SHOPIFY_CLIENT_SECRET].filter(
    (s): s is string => !!s
  );
  const supplied = Buffer.from(header);
  for (const secret of secrets) {
    const digest = Buffer.from(createHmac('sha256', secret).update(rawBody, 'utf8').digest('base64'));
    if (digest.length === supplied.length && timingSafeEqual(digest, supplied)) return true;
  }
  return false;
}

export function shopifyAdminConfigured(): boolean {
  return (
    !!process.env.SHOPIFY_SHOP_DOMAIN &&
    (!!process.env.SHOPIFY_ADMIN_TOKEN ||
      (!!process.env.SHOPIFY_CLIENT_ID && !!process.env.SHOPIFY_CLIENT_SECRET))
  );
}

let cachedToken: { token: string; expiresAt: number } | null = null;

async function adminToken(): Promise<string> {
  if (process.env.SHOPIFY_ADMIN_TOKEN) return process.env.SHOPIFY_ADMIN_TOKEN;
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.token;
  const res = await fetch(`https://${process.env.SHOPIFY_SHOP_DOMAIN}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.SHOPIFY_CLIENT_ID ?? '',
      client_secret: process.env.SHOPIFY_CLIENT_SECRET ?? '',
    }),
  });
  if (!res.ok) throw new Error(`Shopify token request failed (${res.status})`);
  const json = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!json.access_token) throw new Error('Shopify token response had no access_token');
  cachedToken = {
    token: json.access_token,
    expiresAt: Date.now() + (json.expires_in ?? 86_399) * 1000,
  };
  return cachedToken.token;
}

async function gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  if (!shopifyAdminConfigured()) throw new Error('Shopify Admin API not configured');
  const res = await fetch(
    `https://${process.env.SHOPIFY_SHOP_DOMAIN}/admin/api/${API_VERSION}/graphql.json`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': await adminToken(),
      },
      body: JSON.stringify({ query, variables }),
    }
  );
  const json = (await res.json()) as { data?: T; errors?: unknown };
  if (!res.ok || json.errors || !json.data) {
    throw new Error(`Shopify GraphQL error (${res.status}): ${JSON.stringify(json.errors ?? json).slice(0, 300)}`);
  }
  return json.data;
}

const orderGid = (id: string) => (id.startsWith('gid://') ? id : `gid://shopify/Order/${id}`);

export async function addOrderTags(orderId: string, tags: string[]): Promise<void> {
  const data = await gql<{ tagsAdd: { userErrors: { message: string }[] } }>(
    `mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`,
    { id: orderGid(orderId), tags }
  );
  const errs = data.tagsAdd.userErrors;
  if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
}

export async function cancelOrder(orderId: string, note: string): Promise<void> {
  const data = await gql<{
    orderCancel: { orderCancelUserErrors: { message: string }[] };
  }>(
    `mutation($id: ID!, $note: String) {
       orderCancel(orderId: $id, reason: CUSTOMER, restock: true, notifyCustomer: false, staffNote: $note) {
         orderCancelUserErrors { message }
       }
     }`,
    { id: orderGid(orderId), note: note.slice(0, 255) }
  );
  const errs = data.orderCancel.orderCancelUserErrors;
  if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
}

export async function productHandle(productId: string | number): Promise<string | null> {
  try {
    const data = await gql<{ product: { handle: string } | null }>(
      `query($id: ID!) { product(id: $id) { handle } }`,
      { id: `gid://shopify/Product/${productId}` }
    );
    return data.product?.handle ?? null;
  } catch (err) {
    console.error('[integrations] product handle lookup failed:', err);
    return null;
  }
}

// ---- order payload helpers (REST webhook JSON) ----

type Json = Record<string, unknown>;

export function isCodOrder(order: Json): boolean {
  const gateways = Array.isArray(order.payment_gateway_names)
    ? (order.payment_gateway_names as unknown[]).map((g) => String(g).toLowerCase())
    : [];
  const gateway = String(order.gateway ?? '').toLowerCase();
  const all = [...gateways, gateway].join(' ');
  if (/cash on delivery|\bcod\b|cash_on_delivery/.test(all)) return true;
  // Shiprocket Checkout marks COD orders as pending with a manual gateway.
  return String(order.financial_status) === 'pending' && /manual|cod/.test(all);
}

export function orderItemsSummary(order: Json, max = 3): string {
  const items = Array.isArray(order.line_items) ? (order.line_items as Json[]) : [];
  const names = items.map((i) => `${i.title ?? 'Item'} x${i.quantity ?? 1}`);
  if (names.length <= max) return names.join(', ');
  return `${names.slice(0, max).join(', ')} +${names.length - max} more`;
}

/** Connection check for the health route. */
export async function shopName(): Promise<string> {
  const data = await gql<{ shop: { name: string } }>(`query { shop { name } }`, {});
  return data.shop.name;
}

export interface ShopifyOrderLookup {
  shopifyOrderId: string;
  phone: string | null;
  email: string | null;
  firstName: string | null;
  fullName: string | null;
  isCod: boolean;
  productId: string | null;
  productHandle: string | null;
}

/**
 * Look an order up by its number (e.g. "15498"). Used for orders the
 * orders/create webhook never saw. Needs the app's protected customer
 * data access (name, email, phone) for the contact fields.
 */
export async function shopifyOrderByNumber(orderNumber: string): Promise<ShopifyOrderLookup | null> {
  if (!shopifyAdminConfigured()) return null;
  const data = await gql<{
    orders: {
      nodes: {
        legacyResourceId: string;
        email: string | null;
        phone: string | null;
        paymentGatewayNames: string[];
        displayFinancialStatus: string | null;
        customer: { firstName: string | null; lastName: string | null; email: string | null; phone: string | null } | null;
        shippingAddress: { firstName: string | null; lastName: string | null; phone: string | null } | null;
        billingAddress: { phone: string | null } | null;
        lineItems: { nodes: { product: { legacyResourceId: string; handle: string } | null }[] };
      }[];
    };
  }>(
    `query($q: String!) {
       orders(first: 1, query: $q) {
         nodes {
           legacyResourceId email phone paymentGatewayNames displayFinancialStatus
           customer { firstName lastName email phone }
           shippingAddress { firstName lastName phone }
           billingAddress { phone }
           lineItems(first: 1) { nodes { product { legacyResourceId handle } } }
         }
       }
     }`,
    { q: `name:${orderNumber}` }
  );
  const o = data.orders.nodes[0];
  if (!o) return null;
  const first = o.shippingAddress?.firstName || o.customer?.firstName || null;
  const last = o.shippingAddress?.lastName || o.customer?.lastName || null;
  const product = o.lineItems.nodes[0]?.product ?? null;
  return {
    shopifyOrderId: o.legacyResourceId,
    phone: o.shippingAddress?.phone || o.phone || o.customer?.phone || o.billingAddress?.phone || null,
    email: o.email || o.customer?.email || null,
    firstName: first,
    fullName: [first, last].filter(Boolean).join(' ') || null,
    isCod: isCodOrder({ payment_gateway_names: o.paymentGatewayNames, financial_status: (o.displayFinancialStatus ?? '').toLowerCase() }),
    productId: product?.legacyResourceId ?? null,
    productHandle: product?.handle ?? null,
  };
}
