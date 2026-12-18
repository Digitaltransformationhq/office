-- These four tables could be read (and changed) by anyone holding the app's public
-- key, without signing in. With row level security on and no policy, only the
-- edge function, which uses the service role key, can reach them. Every other
-- table was already closed. Safe to run more than once.
ALTER TABLE IF EXISTS public.accounting_control_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.approval_requests        ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.approval_routing_rules   ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.document_movements       ENABLE ROW LEVEL SECURITY;
