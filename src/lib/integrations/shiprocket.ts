// Shiprocket tracking webhook (Settings → API → Webhooks) + an optional
// API fallback to look up the customer when the order didn't come
// through our Shopify webhook (e.g. orders placed before it existed).
//
// Env (optional, for the fallback): SHIPROCKET_API_EMAIL,
// SHIPROCKET_API_PASSWORD — an API user from Settings → API → Configure.

type Json = Record<string, unknown>;

export type ShipEvent = 'shipped' | 'out_for_delivery' | 'ndr' | 'delivered' | 'rto' | 'other';

export interface TrackingUpdate {
  awb: string;
  orderNumber: string | null; // Shopify order number, e.g. "15506"
  srOrderId: string | null;
  courier: string;
  status: string;
  event: ShipEvent;
  isReturn: boolean;
}

function str(v: unknown): string {
  return typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
}

export function classifyStatus(status: string, isReturn: boolean): ShipEvent {
  const s = status.toUpperCase();
  if (isReturn || s.includes('RTO') || s.includes('RETURN')) return 'rto';
  if (s.includes('UNDELIVERED') || s.includes('NDR') || s.includes('FAILED DELIVERY') || s.includes('DELIVERY FAILED'))
    return 'ndr';
  if (s.includes('OUT FOR DELIVERY')) return 'out_for_delivery';
  if (s === 'DELIVERED' || s.startsWith('DELIVERED')) return 'delivered';
  if (s.includes('PICKED UP') || s.includes('SHIPPED') || s.includes('IN TRANSIT') || s.includes('REACHED'))
    return 'shipped';
  return 'other';
}

/** Channel order id like "15506", "#15506" or "15506_123" → "15506". */
export function orderNumberFrom(raw: string): string | null {
  const m = /^#?\s*(\d+)/.exec(raw.trim());
  return m ? m[1] : null;
}

export function parseTracking(body: unknown): TrackingUpdate | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Json;
  const awb = str(b.awb) || str(b.awb_code);
  if (!awb) return null;
  const status = str(b.current_status) || str(b.shipment_status) || str(b.status);
  const isReturn = str(b.is_return) === '1' || b.is_return === true;
  const rawOrder = str(b.order_id) || str(b.channel_order_id);
  return {
    awb,
    orderNumber: rawOrder ? orderNumberFrom(rawOrder) : null,
    srOrderId: str(b.sr_order_id) || null,
    courier: str(b.courier_name) || 'our courier partner',
    status,
    event: classifyStatus(status, isReturn),
    isReturn,
  };
}

// ---- API fallback ----

let cached: { token: string; expiresAt: number } | null = null;

export async function apiToken(): Promise<string | null> {
  const email = process.env.SHIPROCKET_API_EMAIL;
  const password = process.env.SHIPROCKET_API_PASSWORD;
  if (!email || !password) return null;
  if (cached && cached.expiresAt > Date.now()) return cached.token;
  const res = await fetch('https://apiv2.shiprocket.in/v1/external/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    console.error('[integrations] Shiprocket login failed', res.status);
    return null;
  }
  const json = (await res.json()) as { token?: string };
  if (!json.token) return null;
  // Tokens last 10 days; refresh well before that.
  cached = { token: json.token, expiresAt: Date.now() + 8 * 24 * 3600 * 1000 };
  return json.token;
}

export interface ShiprocketOrderInfo {
  phone: string | null;
  name: string | null;
  email: string | null;
  orderNumber: string | null;
  isCod: boolean;
  firstProduct: string | null;
}

export async function fetchShiprocketOrder(srOrderId: string): Promise<ShiprocketOrderInfo | null> {
  const url = `https://apiv2.shiprocket.in/v1/external/orders/show/${encodeURIComponent(srOrderId)}`;
  let token = await apiToken();
  if (!token) return null;
  let res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  // The same API user may be shared with another tool; if our cached
  // token was invalidated, log in again once.
  if (res.status === 401) {
    cached = null;
    token = await apiToken();
    if (!token) return null;
    res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  }
  if (!res.ok) return null;
  const json = (await res.json()) as { data?: Json };
  const d = json.data;
  if (!d) return null;
  const products = Array.isArray(d.products) ? (d.products as Json[]) : [];
  return {
    phone: str(d.customer_phone) || null,
    name: str(d.customer_name) || null,
    email: str(d.customer_email) || null,
    orderNumber: orderNumberFrom(str(d.channel_order_id)),
    isCod: str(d.payment_method).toLowerCase() === 'cod',
    firstProduct: products[0] ? str(products[0].name) || null : null,
  };
}
