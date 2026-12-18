-- Hourly run of the WhatsApp upload reminders, 10:00 to 17:00 India time.
--
-- The function itself decides whether today is a reminder day (2nd–10th of the
-- month) and sends each reminder at most once per client per month, so running
-- it every hour is safe: later runs only pick up what an earlier run left over
-- (it sends at most 100 a run, and no more than the daily limit).
--
-- Before running this in the Supabase SQL editor, replace
--   <WHATSAPP_SHARED_SECRET>  with the same value you set as the function secret
--                             (supabase secrets set WHATSAPP_SHARED_SECRET=...)
--
-- To stop it:  SELECT cron.unschedule('whatsapp-upload-reminders');
-- To see runs: SELECT * FROM cron.job_run_details ORDER BY start_time DESC LIMIT 20;
--              SELECT * FROM net._http_response ORDER BY created DESC LIMIT 20;

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

-- Replace an earlier version of the job, if any.
SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'whatsapp-upload-reminders';

-- pg_cron runs in UTC: 04:30–11:30 UTC is 10:00–17:00 IST.
SELECT cron.schedule(
  'whatsapp-upload-reminders',
  '30 4-11 * * *',
  $$
  SELECT net.http_post(
    url := 'https://pgdqftqcnbioyxfushuq.supabase.co/functions/v1/make-server-0abfa7cf/whatsapp/run-reminders',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      -- The public anon key (the same one the web app ships with), to pass the function's login check.
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InBnZHFmdHFjbmJpb3l4ZnVzaHVxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzcwODkxMTksImV4cCI6MjA5MjY2NTExOX0.pl8mMHykwhAZpZ-QlEQwNpJtwpVgJpE_Xa48mlG0B3A',
      'x-whatsapp-secret', '<WHATSAPP_SHARED_SECRET>'
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);
