// Thin wrapper over the CRM's own send core so every integration
// message lands in the inbox exactly like a manual/API send.

import { supabaseAdmin } from '@/lib/automations/admin-client';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import { TEMPLATE_LANGUAGE } from './config';

/** Meta rejects template params with newlines/tabs or 4+ spaces. */
export function cleanParam(value: unknown, max = 900): string {
  const s = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {4,}/g, '   ')
    .trim();
  return (s || '-').slice(0, max);
}

export interface TemplateSend {
  accountId: string;
  phone: string; // E.164 with +
  name?: string | null;
  template: string;
  body: unknown[];
  /** Button index → param (URL suffix or quick-reply payload). */
  buttons?: Record<number, string>;
}

export async function sendTemplateToPhone(args: TemplateSend): Promise<{
  conversationId: string;
  contactId: string;
  whatsappMessageId: string;
}> {
  const db = supabaseAdmin();
  const resolved = await resolveConversationByPhone(db, args.accountId, args.phone, args.name ?? null);
  const body = args.body.map((v) => cleanParam(v));
  const result = await sendMessageToConversation(db, args.accountId, {
    conversationId: resolved.conversationId,
    messageType: 'template',
    templateName: args.template,
    templateLanguage: TEMPLATE_LANGUAGE,
    templateParams: body,
    templateMessageParams: { body, buttonParams: args.buttons ?? {} },
  });
  return {
    conversationId: resolved.conversationId,
    contactId: resolved.contactId,
    whatsappMessageId: result.whatsappMessageId,
  };
}

/** Free-form reply inside the 24h window (e.g. after a button tap). */
export async function sendTextInConversation(
  accountId: string,
  conversationId: string,
  text: string
): Promise<void> {
  await sendMessageToConversation(supabaseAdmin(), accountId, {
    conversationId,
    messageType: 'text',
    contentText: text,
  });
}

/** Append a note-like system line to the integration event log. */
export async function logEvent(
  source: string,
  outcome: string,
  payload: unknown,
  eventKey?: string | null
): Promise<boolean> {
  const { error } = await supabaseAdmin()
    .from('integration_events')
    .insert({ source, outcome, payload: payload ?? null, event_key: eventKey ?? null });
  // Unique violation on event_key = a retry we've already handled.
  if (error && error.code === '23505') return false;
  if (error) console.error('[integrations] event log failed:', error.message);
  return true;
}
