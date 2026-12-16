// Shiprocket Checkout (Fastrr) "Abandon Cart" webhook → cart fields.
//
// Shiprocket publishes no schema for this webhook. Payloads seen in the
// wild are one flat cart object ({ cart_id, phone_number, first_name,
// checkout_url, total_price, latest_stage, items: [...] }), sometimes
// wrapped in `data` / `cart`. The parser is forgiving about names, and
// every raw delivery is kept in integration_events to check against.
// (Field-name list informed by astrik43/wacrm, MIT.)

import { STORE_URL } from './config';
import { firstPhone } from './phone';

type Json = Record<string, unknown>;

export interface AbandonedCart {
  cartId: string;
  phone: string;
  firstName: string;
  total: string;
  items: string;
  /** Path appended to STORE_URL + "/" in the template's URL button. */
  linkSuffix: string;
}

export type CartParse =
  | { ok: true; cart: AbandonedCart }
  | { ok: false; reason: 'invalid' | 'no_id' | 'no_phone' | 'completed' };

const obj = (v: unknown): Json | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
const str = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
function pick(src: Json | null, ...keys: string[]): string {
  if (!src) return '';
  for (const k of keys) {
    const v = str(src[k]);
    if (v) return v;
  }
  return '';
}

const COMPLETED = /order[_ ]?(placed|created|complete)|converted|completed|success/i;

function linkSuffixFor(checkoutUrl: string, items: Json[]): string {
  const store = new URL(STORE_URL);
  if (checkoutUrl) {
    try {
      const u = new URL(checkoutUrl);
      if (u.hostname.replace(/^www\./, '') === store.hostname.replace(/^www\./, '')) {
        return (u.pathname + u.search).replace(/^\/+/, '') || 'cart';
      }
    } catch {
      /* not a URL */
    }
  }
  // Shopify cart permalink rebuilds the cart: /cart/<variant>:<qty>,…
  const parts = items
    .map((i) => {
      const vid = /(\d+)$/.exec(pick(i, 'variant_id', 'variantId', 'id'))?.[1];
      const qty = Number(pick(i, 'quantity', 'qty')) || 1;
      return vid ? `${vid}:${qty}` : null;
    })
    .filter((p): p is string => !!p);
  return parts.length ? `cart/${parts.join(',')}` : 'cart';
}

export function parseAbandonedCart(body: unknown): CartParse {
  const root = obj(body);
  if (!root) return { ok: false, reason: 'invalid' };
  const cart = obj(root.data) ?? obj(root.cart) ?? obj(root.payload) ?? root;

  const stage = pick(cart, 'latest_stage', 'stage', 'status');
  if (stage && COMPLETED.test(stage)) return { ok: false, reason: 'completed' };

  const cartId = pick(cart, 'cart_id', 'cartId', 'checkout_id', 'token', 'id');
  if (!cartId) return { ok: false, reason: 'no_id' };

  const customer = obj(cart.customer) ?? obj(cart.user) ?? {};
  const billing = obj(cart.billing_address) ?? {};
  const shipping = obj(cart.shipping_address) ?? {};
  const phone = firstPhone(
    pick(cart, 'phone_number', 'phone', 'mobile', 'contact_number'),
    pick(customer, 'phone', 'phone_number', 'mobile'),
    pick(shipping, 'phone', 'phone_number'),
    pick(billing, 'phone', 'phone_number')
  );
  if (!phone) return { ok: false, reason: 'no_phone' };

  const firstName =
    pick(cart, 'first_name', 'firstName') ||
    pick(customer, 'first_name', 'firstName', 'name') ||
    pick(shipping, 'first_name', 'name') ||
    'there';

  const items = (
    Array.isArray(cart.items) ? cart.items : Array.isArray(cart.line_items) ? cart.line_items : []
  )
    .map(obj)
    .filter((i): i is Json => !!i);
  const titles = items.map((i) => pick(i, 'title', 'name', 'product_name')).filter(Boolean);
  const itemsText =
    titles.length <= 3 ? titles.join(', ') : `${titles.slice(0, 3).join(', ')} +${titles.length - 3} more`;

  return {
    ok: true,
    cart: {
      cartId,
      phone,
      firstName: firstName.split(' ')[0],
      total: pick(cart, 'total_price', 'total', 'amount', 'subtotal_price'),
      items: itemsText || 'your stickers',
      linkSuffix: linkSuffixFor(pick(cart, 'checkout_url', 'cart_url', 'abandoned_checkout_url', 'url'), items),
    },
  };
}
