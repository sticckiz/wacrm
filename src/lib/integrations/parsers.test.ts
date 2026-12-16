import { describe, expect, it } from 'vitest';
import { toE164India } from './phone';
import { parseAbandonedCart } from './cart';
import { classifyStatus, orderNumberFrom, parseTracking } from './shiprocket';
import { isCodOrder, orderItemsSummary } from './shopify';

describe('toE164India', () => {
  it.each([
    ['9876543210', '+919876543210'],
    ['09876543210', '+919876543210'],
    ['+91 98765 43210', '+919876543210'],
    ['919876543210', '+919876543210'],
    ['12345', null],
    ['', null],
  ])('%s → %s', (input, out) => {
    expect(toE164India(input)).toBe(out);
  });
});

describe('Shiprocket tracking', () => {
  it('parses a delivered payload', () => {
    const u = parseTracking({
      awb: '347911105891854',
      current_status: 'DELIVERED',
      order_id: '15506',
      sr_order_id: 1805497870,
      courier_name: 'Delhivery',
      is_return: 0,
    });
    expect(u).toMatchObject({ awb: '347911105891854', orderNumber: '15506', event: 'delivered', srOrderId: '1805497870' });
  });
  it('classifies statuses', () => {
    expect(classifyStatus('PICKED UP', false)).toBe('shipped');
    expect(classifyStatus('IN TRANSIT', false)).toBe('shipped');
    expect(classifyStatus('UNDELIVERED', false)).toBe('ndr');
    expect(classifyStatus('OUT FOR DELIVERY', false)).toBe('out_for_delivery');
    expect(classifyStatus('RTO DELIVERED', false)).toBe('rto');
    expect(classifyStatus('DELIVERED', true)).toBe('rto');
  });
  it('extracts the Shopify order number', () => {
    expect(orderNumberFrom('#15506')).toBe('15506');
    expect(orderNumberFrom('15506_123')).toBe('15506');
    expect(orderNumberFrom('abc')).toBeNull();
  });
});

describe('Fastrr abandoned cart', () => {
  it('parses a flat cart and builds a cart permalink', () => {
    const r = parseAbandonedCart({
      cart_id: 'abc123',
      phone_number: '9876543210',
      first_name: 'Rahul Kumar',
      checkout_url: 'https://checkout.shiprocket.in/xyz',
      total_price: '299.00',
      items: [
        { title: 'Bike Sticker', variant_id: 111, quantity: 2 },
        { title: 'JDM Sticker', variant_id: 'gid://shopify/ProductVariant/222', quantity: 1 },
      ],
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.cart.phone).toBe('+919876543210');
      expect(r.cart.firstName).toBe('Rahul');
      expect(r.cart.linkSuffix).toBe('cart/111:2,222:1');
      expect(r.cart.items).toBe('Bike Sticker, JDM Sticker');
    }
  });
  it('keeps a store-domain checkout link', () => {
    const r = parseAbandonedCart({ data: { cart_id: 'c1', phone: '+919876543210', checkout_url: 'https://sticckiz.com/checkouts/cn/abc?x=1' } });
    expect(r.ok && r.cart.linkSuffix).toBe('checkouts/cn/abc?x=1');
  });
  it('skips converted carts and missing phones', () => {
    expect(parseAbandonedCart({ cart_id: 'c', phone: '9876543210', latest_stage: 'ORDER_PLACED' })).toEqual({ ok: false, reason: 'completed' });
    expect(parseAbandonedCart({ cart_id: 'c' })).toEqual({ ok: false, reason: 'no_phone' });
  });
});

describe('Shopify order helpers', () => {
  it('detects COD', () => {
    expect(isCodOrder({ payment_gateway_names: ['Cash on Delivery (COD)'] })).toBe(true);
    expect(isCodOrder({ payment_gateway_names: ['razorpay'], financial_status: 'paid' })).toBe(false);
  });
  it('summarises items', () => {
    const order = { line_items: [1, 2, 3, 4, 5].map((n) => ({ title: `S${n}`, quantity: 1 })) };
    expect(orderItemsSummary(order)).toBe('S1 x1, S2 x1, S3 x1 +2 more');
  });
});

import { looksLikeQuestion } from './reviews';
describe('review capture', () => {
  it('treats support questions as non-reviews', () => {
    expect(looksLikeQuestion('where is my order?')).toBe(true);
    expect(looksLikeQuestion('order kab aayega')).toBe(true);
    expect(looksLikeQuestion('I want a refund')).toBe(true);
    expect(looksLikeQuestion('Loved the stickers, great quality and fast delivery!')).toBe(false);
    expect(looksLikeQuestion('Bahut badhiya stickers hai')).toBe(false);
  });
});
describe('review capture edge cases', () => {
  it('keeps longer reviews that mention a keyword', () => {
    expect(looksLikeQuestion('Love how they look on my laptop, quality is top notch and delivery was quick')).toBe(false);
    expect(looksLikeQuestion('kya mast stickers hai yaar')).toBe(false);
  });
});
