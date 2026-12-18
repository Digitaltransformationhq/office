-- Removes the WhatsApp feature's tables, columns and scheduled job.
-- Undoes supabase/migrations/20261218000000_add_whatsapp_messages.sql and
-- supabase/sql/schedule-whatsapp-reminders.sql. The message log is lost.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'whatsapp-upload-reminders';
  END IF;
END $$;

DROP TABLE IF EXISTS public.whatsapp_messages;

ALTER TABLE public.clients DROP COLUMN IF EXISTS whatsapp_number;
ALTER TABLE public.clients DROP COLUMN IF EXISTS whatsapp_opt_in;
ALTER TABLE public.clients DROP COLUMN IF EXISTS whatsapp_opt_in_at;
ALTER TABLE public.clients DROP COLUMN IF EXISTS whatsapp_opt_in_by_name;
ALTER TABLE public.clients DROP COLUMN IF EXISTS whatsapp_opted_out_at;

COMMIT;
