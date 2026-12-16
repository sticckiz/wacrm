// Event handlers for the store integrations. Each one is called from a
// route after the request is authenticated and logged.

import { supabaseAdmin } from '@/lib/automations/admin-client';
import {
  BUTTON_PREFIX,
  CART_REMINDER_MINUTES,
  REVIEW_DELAY_DAYS,
  TEMPLATES,
} from './config';
import { firstPhone } from './phone';
import { logEvent, sendTemplateToPhone, sendTextInConversation } from './send';
import {
  addOrderTags,
  cancelOrder,
  isCodOrder,
  orderItemsSummary,
  productHandle,
  shopifyAdminConfigured,
  shopifyOrderByNumber,
} from './shopify';
import { fetchShiprocketOrder, type TrackingUpdate } from './shiprocket';
import type { AbandonedCart } from './cart';
import { cancelCartJobs, scheduleJob } from './jobs';
import { handleRatingTap } from './reviews';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const s = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());

interface OrderRow {
  id: string;
  account_id: string;
  shopify_order_id: string | null;
  order_number: string;
  phone: string | null;
  customer_name: string | null;
  is_cod: boolean;
  cod_status: string | null;
  awb: string | null;
  product_handle: string | null;
}

const ORDER_COLS =
  'id, account_id, shopify_order_id, order_number, phone, customer_name, is_cod, cod_status, awb, product_handle';

async function updateOrder(id: string, patch: Record<string, unknown>) {
  const db = supabaseAdmin();
  const next: Record<string, unknown> = { ...patch, updated_at: new Date().toISOString() };
  if (patch.data && typeof patch.data === 'object') {
    // Merge into the existing JSON so earlier keys (items, source) survive.
    const { data: row } = await db.from('integration_orders').select('data').eq('id', id).maybeSingle();
    next.data = { ...((row?.data as Record<string, unknown>) ?? {}), ...(patch.data as Record<string, unknown>) };
  }
  await db.from('integration_orders').update(next).eq('id', id);
}

// ============================================================
// Shopify orders/create
// ============================================================

export async function handleShopifyOrder(accountId: string, order: Json): Promise<string> {
  const orderNumber = s(order.order_number) || s(order.name).replace(/^#/, '');
  if (!orderNumber) return 'skipped: no order number';

  const shipping = obj(order.shipping_address);
  const billing = obj(order.billing_address);
  const customer = obj(order.customer);
  const phone = firstPhone(order.phone, shipping.phone, billing.phone, customer.phone);
  const name =
    s(shipping.first_name) || s(customer.first_name) || s(billing.first_name) || 'there';
  const fullName =
    [s(shipping.first_name), s(shipping.last_name)].filter(Boolean).join(' ') ||
    [s(customer.first_name), s(customer.last_name)].filter(Boolean).join(' ') ||
    name;
  const email = s(order.email) || s(order.contact_email) || s(customer.email) || null;
  const isCod = isCodOrder(order);
  const total = s(order.total_price);

  const items = Array.isArray(order.line_items) ? (order.line_items as Json[]) : [];
  const firstProductId = items[0] ? s(items[0].product_id) : '';
  const handle =
    firstProductId && shopifyAdminConfigured() ? await productHandle(firstProductId) : null;

  const { data: row, error } = await supabaseAdmin()
    .from('integration_orders')
    .upsert(
      {
        account_id: accountId,
        shopify_order_id: s(order.id) || null,
        order_number: orderNumber,
        phone,
        customer_name: name,
        is_cod: isCod,
        total,
        cod_status: isCod ? 'pending' : null,
        product_handle: handle,
        product_id: firstProductId || null,
        email,
        customer_full_name: fullName,
        data: { items: orderItemsSummary(order, 10) },
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'account_id,order_number' }
    )
    .select(ORDER_COLS)
    .single();
  if (error) throw new Error(`order upsert failed: ${error.message}`);

  if (!phone) return 'saved: no phone on order';
  const cancelled = await cancelCartJobs(phone);

  if (!isCod) return `saved prepaid order; ${cancelled} cart reminders cancelled`;

  await sendTemplateToPhone({
    accountId,
    phone,
    name,
    template: TEMPLATES.codConfirm,
    body: [name, `#${orderNumber}`, `₹${total}`, orderItemsSummary(order)],
    buttons: {
      0: `${BUTTON_PREFIX}cod_confirm:${orderNumber}`,
      1: `${BUTTON_PREFIX}cod_cancel:${orderNumber}`,
    },
  });
  return `COD confirmation sent to order ${(row as OrderRow).order_number}`;
}

// ============================================================
// Shiprocket tracking
// ============================================================

async function findOrderForTracking(accountId: string, u: TrackingUpdate): Promise<OrderRow | null> {
  const db = supabaseAdmin();
  const { data: byAwb } = await db
    .from('integration_orders')
    .select(ORDER_COLS)
    .eq('account_id', accountId)
    .eq('awb', u.awb)
    .maybeSingle();
  if (byAwb) return byAwb as OrderRow;

  if (u.orderNumber) {
    const { data: byNum } = await db
      .from('integration_orders')
      .select(ORDER_COLS)
      .eq('account_id', accountId)
      .eq('order_number', u.orderNumber)
      .maybeSingle();
    if (byNum) return byNum as OrderRow;
  }

  // Not seen via the webhook (older order) — look it up in Shopify first.
  // (Shiprocket's API masks the buyer's phone as "xxxxxxxxxx".)
  if (u.orderNumber && shopifyAdminConfigured()) {
    try {
      const so = await shopifyOrderByNumber(u.orderNumber);
      const sPhone = firstPhone(so?.phone);
      if (so && sPhone) {
        const { data: created } = await db
          .from('integration_orders')
          .upsert(
            {
              account_id: accountId,
              shopify_order_id: so.shopifyOrderId,
              order_number: u.orderNumber,
              phone: sPhone,
              customer_name: so.firstName || 'there',
              customer_full_name: so.fullName,
              email: so.email,
              is_cod: so.isCod,
              awb: u.awb,
              product_id: so.productId,
              product_handle: so.productHandle,
              data: { source: 'shopify_lookup' },
            },
            { onConflict: 'account_id,order_number' }
          )
          .select(ORDER_COLS)
          .single();
        if (created) return created as OrderRow;
      }
    } catch (err) {
      console.error('[integrations] Shopify order lookup failed:', err);
    }
  }

  // Last resort: Shiprocket (works only if it returns an unmasked phone).
  if (!u.srOrderId) return null;
  const info = await fetchShiprocketOrder(u.srOrderId);
  const phone = firstPhone(info?.phone);
  const orderNumber = info?.orderNumber || u.orderNumber;
  if (!info || !phone || !orderNumber) return null;
  const { data: created } = await db
    .from('integration_orders')
    .upsert(
      {
        account_id: accountId,
        order_number: orderNumber,
        phone,
        customer_name: (info.name || 'there').split(' ')[0],
        customer_full_name: info.name,
        email: info.email,
        is_cod: info.isCod,
        awb: u.awb,
        data: { source: 'shiprocket', first_product: info.firstProduct },
      },
      { onConflict: 'account_id,order_number' }
    )
    .select(ORDER_COLS)
    .single();
  return (created as OrderRow) ?? null;
}

function reviewPath(order: OrderRow): string {
  return order.product_handle
    ? `products/${order.product_handle}#judgeme_product_reviews`
    : process.env.STORE_REVIEW_FALLBACK_PATH || 'pages/reviews';
}

export async function handleTracking(accountId: string, u: TrackingUpdate): Promise<string> {
  if (u.event === 'other' || u.event === 'rto' || u.event === 'out_for_delivery') {
    return `ignored status ${u.status}`;
  }

  // Find the customer first, so an unknown AWB doesn't burn the
  // dedupe slot (a later update can still match once we know them).
  const order = await findOrderForTracking(accountId, u);
  if (!order || !order.phone) return `no customer found for AWB ${u.awb}`;

  // One message per AWB per event (NDR: once per day).
  const day = new Date().toISOString().slice(0, 10);
  const key = `logistics:${u.awb}:${u.event}${u.event === 'ndr' ? `:${day}` : ''}`;
  const first = await logEvent('logistics_dedupe', 'claimed', { status: u.status }, key);
  if (!first) return `duplicate ${u.event} for ${u.awb}`;
  await updateOrder(order.id, { awb: u.awb, last_ship_status: u.status });
  const name = order.customer_name || 'there';

  if (u.event === 'shipped') {
    await sendTemplateToPhone({
      accountId,
      phone: order.phone,
      name,
      template: TEMPLATES.shipped,
      body: [name, `#${order.order_number}`, u.courier],
      buttons: { 0: u.awb },
    });
    return `shipped message sent for #${order.order_number}`;
  }

  if (u.event === 'ndr') {
    await sendTemplateToPhone({
      accountId,
      phone: order.phone,
      name,
      template: TEMPLATES.ndr,
      body: [name, `#${order.order_number}`],
      buttons: {
        0: `${BUTTON_PREFIX}ndr_reattempt:${order.order_number}`,
        1: `${BUTTON_PREFIX}ndr_cancel:${order.order_number}`,
      },
    });
    return `NDR message sent for #${order.order_number}`;
  }

  // delivered → review request later
  const runAt = new Date(Date.now() + REVIEW_DELAY_DAYS * 24 * 3600 * 1000);
  await scheduleJob({
    accountId,
    kind: 'review_request',
    dedupeKey: `review:${order.order_number}`,
    phone: order.phone,
    runAt,
    data: { name, orderNumber: `#${order.order_number}`, reviewPath: reviewPath(order) },
  });
  return `review request scheduled for #${order.order_number} at ${runAt.toISOString()}`;
}

// ============================================================
// Shiprocket Checkout abandoned cart
// ============================================================

export async function handleAbandonedCart(accountId: string, cart: AbandonedCart): Promise<string> {
  let scheduled = 0;
  for (let i = 0; i < CART_REMINDER_MINUTES.length; i++) {
    const ok = await scheduleJob({
      accountId,
      kind: `cart_reminder_${i + 1}`,
      dedupeKey: `cart:${cart.cartId}:${i + 1}`,
      phone: cart.phone,
      runAt: new Date(Date.now() + CART_REMINDER_MINUTES[i] * 60_000),
      data: { firstName: cart.firstName, items: cart.items, total: cart.total, linkSuffix: cart.linkSuffix },
    });
    if (ok) scheduled += 1;
  }
  return `${scheduled} cart reminders scheduled for cart ${cart.cartId}`;
}

// ============================================================
// Quick-reply buttons on our templates (sx:…)
// ============================================================

function samePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const da = (a ?? '').replace(/\D/g, '').slice(-10);
  const db = (b ?? '').replace(/\D/g, '').slice(-10);
  return da.length === 10 && da === db;
}

export async function handleIntegrationButton(args: {
  accountId: string;
  conversationId: string;
  payload: string;
  /** Phone of the contact who tapped — must match the order's phone. */
  fromPhone: string | null | undefined;
}): Promise<boolean> {
  if (!args.payload.startsWith(BUTTON_PREFIX)) return false;
  const [action, ref] = args.payload.slice(BUTTON_PREFIX.length).split(':');
  if (!action || !ref) return false;

  // Only the customer the order belongs to can act on it.
  const { data: owner } = await supabaseAdmin()
    .from('integration_orders')
    .select('phone')
    .eq('account_id', args.accountId)
    .eq('order_number', ref)
    .maybeSingle();
  if (owner && !samePhone(owner.phone, args.fromPhone)) {
    await logEvent('button', `ignored: tap from a different phone for order ${ref}`, { action });
    return true;
  }

  const rate = /^rate([1-5])$/.exec(action);
  if (rate) {
    await handleRatingTap({
      accountId: args.accountId,
      conversationId: args.conversationId,
      orderNumber: ref,
      rating: Number(rate[1]),
    });
    await logEvent('button', `rated ${rate[1]}`, { order: ref });
    return true;
  }

  const { data } = await supabaseAdmin()
    .from('integration_orders')
    .select(ORDER_COLS)
    .eq('account_id', args.accountId)
    .eq('order_number', ref)
    .maybeSingle();
  const order = data as OrderRow | null;
  const reply = (text: string) => sendTextInConversation(args.accountId, args.conversationId, text);
  if (!order) {
    await reply('Thanks! Our team will get back to you shortly.');
    await logEvent('button', `order ${ref} not found`, { payload: args.payload });
    return true;
  }
  const name = order.customer_name || 'there';
  const num = `#${order.order_number}`;

  try {
    switch (action) {
      case 'cod_confirm': {
        if (order.cod_status === 'confirmed') {
          await reply(`Your order ${num} is already confirmed ✅`);
          break;
        }
        await updateOrder(order.id, { cod_status: 'confirmed' });
        if (order.shopify_order_id && shopifyAdminConfigured()) {
          await addOrderTags(order.shopify_order_id, ['cod-confirmed']);
        }
        await reply(`Thank you ${name}! Your COD order ${num} is confirmed ✅ We'll ship it soon and send you the tracking link here.`);
        break;
      }
      case 'cod_cancel': {
        if (order.cod_status === 'cancelled') {
          await reply(`Your order ${num} is already cancelled.`);
          break;
        }
        let cancelledInShopify = false;
        if (order.shopify_order_id && shopifyAdminConfigured()) {
          try {
            await cancelOrder(order.shopify_order_id, 'Customer cancelled the COD order on WhatsApp');
            await addOrderTags(order.shopify_order_id, ['cod-cancelled-whatsapp']);
            cancelledInShopify = true;
          } catch (err) {
            console.error('[integrations] Shopify cancel failed:', err);
          }
        }
        await updateOrder(order.id, { cod_status: cancelledInShopify ? 'cancelled' : 'cancel_requested' });
        await reply(
          cancelledInShopify
            ? `Okay ${name}, your order ${num} has been cancelled. If this was a mistake, just reply here and we'll help you reorder.`
            : `Okay ${name}, we've noted your request to cancel order ${num}. Our team will process it shortly.`
        );
        break;
      }
      case 'ndr_reattempt': {
        await updateOrder(order.id, { data: { ndr_action: 'reattempt', at: new Date().toISOString() } });
        if (order.shopify_order_id && shopifyAdminConfigured()) {
          await addOrderTags(order.shopify_order_id, ['ndr-reattempt-requested']);
        }
        await reply(`Thanks ${name}! We'll ask the courier to re-attempt delivery of ${num}. Please keep your phone reachable. If the address needs a change, just type it here.`);
        break;
      }
      case 'ndr_cancel': {
        await updateOrder(order.id, { data: { ndr_action: 'cancel', at: new Date().toISOString() } });
        if (order.shopify_order_id && shopifyAdminConfigured()) {
          await addOrderTags(order.shopify_order_id, ['ndr-cancel-requested']);
        }
        await reply(`Okay ${name}, we've noted that you don't want order ${num} anymore. Our team will take care of it.`);
        break;
      }
      default:
        return false;
    }
    await logEvent('button', action, { order: order.order_number });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await logEvent('button', `failed: ${message.slice(0, 200)}`, { payload: args.payload });
    console.error('[integrations] button handler failed:', message);
  }
  return true;
}
