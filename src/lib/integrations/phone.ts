// Indian-store phone normalisation: Shopify, Shiprocket and Fastrr send
// numbers as "9876543210", "09876543210", "+91 98765 43210",
// "919876543210" … We need E.164 with a leading + for the send core.

export function toE164India(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const hasPlus = s.startsWith('+');
  let digits = s.replace(/\D/g, '');
  if (!digits) return null;

  if (hasPlus) {
    return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  }
  digits = digits.replace(/^0+/, '');
  if (digits.length === 10 && /^[6-9]/.test(digits)) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return null;
}

/** First non-empty, normalisable phone among the candidates. */
export function firstPhone(...candidates: unknown[]): string | null {
  for (const c of candidates) {
    const p = toE164India(c);
    if (p) return p;
  }
  return null;
}
