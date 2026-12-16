-- WhatsApp → Judge.me reviews.

ALTER TABLE public.integration_orders
  ADD COLUMN IF NOT EXISTS email TEXT,
  ADD COLUMN IF NOT EXISTS customer_full_name TEXT,
  ADD COLUMN IF NOT EXISTS product_id TEXT;

-- One row per review conversation (rating tapped → text/photo → posted).
CREATE TABLE IF NOT EXISTS public.integration_reviews (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  order_number    TEXT NOT NULL,
  phone           TEXT NOT NULL,
  conversation_id UUID,
  rating          INT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body            TEXT,
  photo_urls      TEXT[] NOT NULL DEFAULT '{}',
  status          TEXT NOT NULL DEFAULT 'awaiting_text', -- awaiting_text | posted | skipped | failed | expired
  result          TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, order_number)
);
CREATE INDEX IF NOT EXISTS integration_reviews_open_idx
  ON public.integration_reviews (phone, status);
ALTER TABLE public.integration_reviews ENABLE ROW LEVEL SECURITY;

-- Public bucket for review photos (Judge.me needs a public image URL).
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('review-photos', 'review-photos', TRUE, 10485760, ARRAY['image/jpeg', 'image/png'])
ON CONFLICT (id) DO NOTHING;
