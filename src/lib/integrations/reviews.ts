// WhatsApp → Judge.me reviews.
//
// Flow: review_request template (5 star quick replies, payload
// `sx:rate<N>:<order>`) → customer taps a rating → we ask for a few
// words (+ optional photo) → their next text is posted to Judge.me via
// POST https://judge.me/api/v1/reviews.
//
// Every rating is posted, low ones included: suppressing negative
// reviews ("review gating") breaks Judge.me's terms and India's online
// review standard. Ratings of 3★ or less are also flagged in the inbox
// so the owner can follow up.
//
// Env: JUDGEME_API_TOKEN (private token), SHOPIFY_SHOP_DOMAIN.

import { supabaseAdmin } from '@/lib/automations/admin-client';
import { decrypt } from '@/lib/whatsapp/encryption';
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api';
import { logEvent, sendTextInConversation } from './send';

const OPEN_WINDOW_HOURS = 24;

const QUESTION_WORDS =
  /\b(where|when|status|track|tracking|refund|return|cancel|replace|exchange|kab|kahan|kaha|kaise|order\s*(id|no|number))\b/i;

/** Short message that reads like a support question, not a review. */
export function looksLikeQuestion(text: string): boolean {
  const t = text.trim();
  if (t.length > 160) return false;
  // Long messages with a stray keyword are usually real reviews.
  return t.endsWith('?') || (t.length <= 60 && QUESTION_WORDS.test(t));
}

type ReviewRow = {
  id: string;
  account_id: string;
  order_number: string;
  phone: string;
  conversation_id: string | null;
  rating: number;
  photo_urls: string[];
  status: string;
  created_at: string;
};

export function judgemeConfigured(): boolean {
  return !!process.env.JUDGEME_API_TOKEN && !!process.env.SHOPIFY_SHOP_DOMAIN;
}

/** Customer tapped ★N on the review request. */
export async function handleRatingTap(args: {
  accountId: string;
  conversationId: string;
  orderNumber: string;
  rating: number;
}): Promise<void> {
  const db = supabaseAdmin();
  const { data: order } = await db
    .from('integration_orders')
    .select('phone, customer_name')
    .eq('account_id', args.accountId)
    .eq('order_number', args.orderNumber)
    .maybeSingle();
  const reply = (t: string) => sendTextInConversation(args.accountId, args.conversationId, t);
  if (!order?.phone) {
    await reply('Thank you for the rating! 💜');
    return;
  }

  const { data: existing } = await db
    .from('integration_reviews')
    .select('status')
    .eq('account_id', args.accountId)
    .eq('order_number', args.orderNumber)
    .maybeSingle();
  if (existing && existing.status === 'posted') {
    await reply('You have already reviewed this order. Thank you! 💜');
    return;
  }

  await db.from('integration_reviews').upsert(
    {
      account_id: args.accountId,
      order_number: args.orderNumber,
      phone: order.phone,
      conversation_id: args.conversationId,
      rating: args.rating,
      status: 'awaiting_text',
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'account_id,order_number' }
  );

  const name = order.customer_name || 'there';
  if (args.rating >= 4) {
    await reply(
      `Thank you ${name}! ${'⭐'.repeat(args.rating)}\n\nCould you type a few words about the stickers? Your review will be shown on sticckiz.com. You can also send a photo of them 📸 before writing.\n\nReply *skip* if you'd rather not write a review.`
    );
  } else {
    await reply(
      `Thank you for being honest, ${name}. We're sorry the order wasn't perfect.\n\nPlease tell us what went wrong — your review will be shown on sticckiz.com, and our team will also personally get back to you to fix it.\n\nReply *skip* if you'd rather not write a review.`
    );
  }
}

async function openReview(accountId: string, phone: string): Promise<ReviewRow | null> {
  const since = new Date(Date.now() - OPEN_WINDOW_HOURS * 3600 * 1000).toISOString();
  const { data } = await supabaseAdmin()
    .from('integration_reviews')
    .select('id, account_id, order_number, phone, conversation_id, rating, photo_urls, status, created_at')
    .eq('account_id', accountId)
    .eq('phone', phone)
    .eq('status', 'awaiting_text')
    .gte('updated_at', since)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as ReviewRow) ?? null;
}

async function storeReviewPhoto(accountId: string, mediaId: string, reviewId: string): Promise<string | null> {
  const db = supabaseAdmin();
  const { data: config } = await db
    .from('whatsapp_config')
    .select('access_token')
    .eq('account_id', accountId)
    .single();
  if (!config) return null;
  const accessToken = decrypt(config.access_token);
  const info = await getMediaUrl({ mediaId, accessToken });
  const { buffer, contentType } = await downloadMedia({
    downloadUrl: info.url,
    accessToken,
    maxBytes: 10 * 1024 * 1024,
  });
  const ext = contentType.includes('png') ? 'png' : 'jpg';
  const path = `${reviewId}/${mediaId}.${ext}`;
  const { error } = await db.storage
    .from('review-photos')
    .upload(path, buffer, { contentType: ext === 'png' ? 'image/png' : 'image/jpeg', upsert: true });
  if (error) throw new Error(`photo upload failed: ${error.message}`);
  return db.storage.from('review-photos').getPublicUrl(path).data.publicUrl;
}

async function postToJudgeme(args: {
  orderNumber: string;
  accountId: string;
  rating: number;
  body: string;
  photoUrls: string[];
}): Promise<string> {
  const { data: order } = await supabaseAdmin()
    .from('integration_orders')
    .select('email, customer_full_name, customer_name, product_id')
    .eq('account_id', args.accountId)
    .eq('order_number', args.orderNumber)
    .maybeSingle();
  if (!order?.email) throw new Error('no customer email on the order (Judge.me requires one)');

  const payload: Record<string, unknown> = {
    shop_domain: process.env.SHOPIFY_SHOP_DOMAIN,
    platform: 'shopify',
    name: order.customer_full_name || order.customer_name || 'Customer',
    reviewer_name_format: 'last_initial',
    email: order.email,
    rating: args.rating,
    body: args.body.slice(0, 5000),
    title: args.body.split(/[.!?\n]/)[0].slice(0, 80),
  };
  if (order.product_id) payload.id = Number(order.product_id);
  if (args.photoUrls.length) payload.picture_urls = args.photoUrls.slice(0, 5);

  const res = await fetch(
    `https://judge.me/api/v1/reviews?api_token=${encodeURIComponent(process.env.JUDGEME_API_TOKEN ?? '')}&shop_domain=${encodeURIComponent(process.env.SHOPIFY_SHOP_DOMAIN ?? '')}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
  );
  const text = await res.text();
  if (!res.ok) throw new Error(`Judge.me ${res.status}: ${text.slice(0, 200)}`);
  return text.slice(0, 200);
}

/**
 * Called for every inbound customer message. Returns true when the
 * message belonged to an open review conversation and was consumed.
 */
export async function captureReviewReply(args: {
  accountId: string;
  conversationId: string;
  phone: string | null | undefined;
  text: string;
  imageMediaId?: string | null;
}): Promise<boolean> {
  if (!args.phone) return false;
  const phone = args.phone.startsWith('+') ? args.phone : `+${args.phone}`;
  const review = await openReview(args.accountId, phone);
  if (!review) return false;

  const db = supabaseAdmin();
  const reply = (t: string) => sendTextInConversation(args.accountId, args.conversationId, t);
  const update = (patch: Record<string, unknown>) =>
    db
      .from('integration_reviews')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', review.id);

  try {
    // Photo: keep it, wait for the text.
    if (args.imageMediaId && review.photo_urls.length < 5) {
      const url = await storeReviewPhoto(args.accountId, args.imageMediaId, review.id);
      if (url) await update({ photo_urls: [...review.photo_urls, url] });
      const caption = args.text.trim();
      if (!caption) {
        await reply('Got the photo 📸 Now please type a few words about the stickers.');
        return true;
      }
      review.photo_urls = url ? [...review.photo_urls, url] : review.photo_urls;
    }

    const text = args.text.trim();
    if (!text) return false;
    if (/^skip$/i.test(text)) {
      await update({ status: 'skipped' });
      await reply('No problem! Thank you for shopping with Sticckiz 💜');
      return true;
    }
    // A question ("where is my order?") is not a review — leave it for
    // the team in the inbox and keep the review open.
    if (looksLikeQuestion(text)) return false;
    if (text.length < 3) {
      await reply('Could you write a little more? Even one sentence helps 🙂');
      return true;
    }

    await update({ body: text });
    if (!judgemeConfigured()) {
      await update({ status: 'failed', result: 'Judge.me not configured' });
      await reply('Thank you so much for your review! 💜');
      return true;
    }
    const result = await postToJudgeme({
      orderNumber: review.order_number,
      accountId: args.accountId,
      rating: review.rating,
      body: text,
      photoUrls: review.photo_urls,
    });
    await update({ status: 'posted', result });
    await reply(
      review.rating >= 4
        ? 'Thank you! Your review is on its way to sticckiz.com 💜'
        : 'Thank you for telling us. Your review has been recorded, and our team will reach out to you here to make it right.'
    );
    await logEvent('review', `posted ${review.rating}★ for #${review.order_number}`, { photos: review.photo_urls.length });
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await update({ status: 'failed', result: message.slice(0, 300) });
    await logEvent('review', `failed: ${message.slice(0, 200)}`, { order: review.order_number });
    await reply('Thank you so much for your review! 💜');
    return true;
  }
}
