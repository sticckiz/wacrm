// ============================================================
// Store integrations (Sticckiz): Shopify orders, Shiprocket tracking,
// Shiprocket Checkout (Fastrr) abandoned carts, Judge.me review links.
//
// Single-store setup: everything is configured through environment
// variables (Hostinger → Environment variables) plus the template
// names below. Nothing here is exposed to the browser.
// ============================================================

import { timingSafeEqual } from 'node:crypto';
import { supabaseAdmin } from '@/lib/automations/admin-client';

/** Meta template names the integrations send. Create these in Templates. */
export const TEMPLATES = {
  /** body: {{1}} name, {{2}} order no, {{3}} total, {{4}} items. QR buttons: Confirm, Cancel */
  codConfirm: 'sticckiz_cod_confirm',
  /** body: {{1}} name, {{2}} order no, {{3}} courier. URL button suffix: AWB */
  shipped: 'sticckiz_order_shipped',
  /** body: {{1}} name, {{2}} order no. QR buttons: Re-attempt delivery, Cancel order */
  ndr: 'sticckiz_delivery_failed',
  /** body: {{1}} name. URL button suffix: checkout path */
  cart1: 'sticckiz_cart_reminder_1',
  cart2: 'sticckiz_cart_reminder_2',
  cart3: 'sticckiz_cart_reminder_3',
  /** body: {{1}} name, {{2}} order no. URL button suffix: product handle path (fallback) */
  review: 'sticckiz_review_request',
  /** body: {{1}} name, {{2}} order no. 5 QR buttons: 5★ … 1★ (payload sx:rate<N>:<order>) */
  reviewRating: 'sticckiz_review_rating',
} as const;

export const TEMPLATE_LANGUAGE = process.env.INTEGRATIONS_TEMPLATE_LANGUAGE || 'en';

/**
 * Minutes after the abandon-cart webhook for each reminder. Fastrr
 * itself waits 15 minutes before firing the webhook (its "Time"
 * setting), so these land at ~30 min, 6 h and 24 h after abandonment.
 */
export const FASTRR_WEBHOOK_DELAY_MINUTES = 15;
export const CART_REMINDER_MINUTES = [30, 6 * 60, 24 * 60].map(
  (m) => m - FASTRR_WEBHOOK_DELAY_MINUTES
);

/** Days after "Delivered" before the review request. */
export const REVIEW_DELAY_DAYS = 3;

export const STORE_URL = (process.env.STORE_URL || 'https://sticckiz.com').replace(/\/+$/, '');

/** Button payload prefix for our quick replies, e.g. `sx:cod_confirm:15506`. */
export const BUTTON_PREFIX = 'sx:';

/** Constant-time check of the shared token in the inbound URLs. */
export function tokenMatches(supplied: string | null | undefined): boolean {
  const expected = process.env.INTEGRATIONS_TOKEN;
  if (!expected || !supplied) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

let cachedAccountId: string | null = null;

/** The one account this install serves (owner of the WhatsApp config). */
export async function integrationAccountId(): Promise<string> {
  if (process.env.INTEGRATIONS_ACCOUNT_ID) return process.env.INTEGRATIONS_ACCOUNT_ID;
  if (cachedAccountId) return cachedAccountId;
  const { data, error } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('account_id')
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error || !data?.account_id) throw new Error('No WhatsApp config found for integrations');
  cachedAccountId = data.account_id as string;
  return cachedAccountId;
}
