-- Store integrations: Shopify orders, Shiprocket tracking, Shiprocket
-- Checkout (Fastrr) abandoned carts and Judge.me review requests.
-- All three tables are server-only (service role). RLS is on with no
-- policies, so the anon/authenticated roles can't read or write them.

-- One row per Shopify order we have seen (or learned from Shiprocket).
CREATE TABLE IF NOT EXISTS public.integration_orders (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  shopify_order_id   TEXT,                 -- numeric Shopify id
  order_number       TEXT NOT NULL,        -- "15506" (no #)
  phone              TEXT,                 -- E.164 with +
  customer_name      TEXT,
  is_cod             BOOLEAN NOT NULL DEFAULT FALSE,
  total              TEXT,
  cod_status         TEXT,                 -- pending | confirmed | cancelled
  awb                TEXT,
  last_ship_status   TEXT,
  product_handle     TEXT,                 -- first line item, for the review link
  data               JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, order_number)
);
CREATE INDEX IF NOT EXISTS integration_orders_awb_idx ON public.integration_orders (awb);
CREATE INDEX IF NOT EXISTS integration_orders_phone_idx ON public.integration_orders (phone);

-- Delayed sends: cart reminders, review requests. `dedupe_key` makes
-- scheduling idempotent across webhook retries.
CREATE TABLE IF NOT EXISTS public.integration_jobs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,              -- cart_reminder_1..3 | review_request
  dedupe_key   TEXT NOT NULL UNIQUE,
  phone        TEXT NOT NULL,
  run_at       TIMESTAMPTZ NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending', -- pending|running|sent|cancelled|failed
  data         JSONB NOT NULL DEFAULT '{}'::jsonb,
  attempts     INT NOT NULL DEFAULT 0,
  last_error   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS integration_jobs_due_idx
  ON public.integration_jobs (status, run_at);
CREATE INDEX IF NOT EXISTS integration_jobs_phone_idx
  ON public.integration_jobs (phone, status);

-- Raw log of every inbound integration webhook (debugging + idempotency).
CREATE TABLE IF NOT EXISTS public.integration_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source      TEXT NOT NULL,               -- shopify | logistics | checkout
  event_key   TEXT UNIQUE,                 -- null = not deduped
  outcome     TEXT,
  payload     JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS integration_events_created_idx
  ON public.integration_events (created_at DESC);

ALTER TABLE public.integration_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_jobs   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_events ENABLE ROW LEVEL SECURITY;
