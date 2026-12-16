-- Security hardening from the Supabase advisor (audit, 16 Dec 2026).

-- 1. Pin search_path on helper functions (no table access, so '' is safe).
ALTER FUNCTION public.update_updated_at_column() SET search_path = '';
ALTER FUNCTION public.update_ai_configs_updated_at() SET search_path = '';
ALTER FUNCTION public.update_ai_knowledge_documents_updated_at() SET search_path = '';
ALTER FUNCTION public._bcast_cols_for_status(text) SET search_path = '';

-- 2. Trigger functions are never meant to be called over the REST API.
--    Postgres checks EXECUTE only when the trigger is created, not when
--    it fires, so revoking it from API roles changes nothing for triggers.
REVOKE EXECUTE ON FUNCTION public.handle_new_user() FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public.broadcast_recipient_aggregate_trigger() FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public.notify_conversation_assigned() FROM anon, authenticated, PUBLIC;

-- 3. Signed-out visitors have no presence to touch.
REVOKE EXECUTE ON FUNCTION public.touch_presence(text) FROM anon, PUBLIC;
GRANT EXECUTE ON FUNCTION public.touch_presence(text) TO authenticated;

-- 4. Covering index for the integrations FK (cascade deletes).
CREATE INDEX IF NOT EXISTS integration_jobs_account_idx ON public.integration_jobs (account_id);
