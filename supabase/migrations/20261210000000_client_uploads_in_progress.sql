-- Client Uploads: add the 'In progress' step to a file's status.
--
-- A file now goes New -> In progress (Start processing) -> Processed (shown as
-- "Completed"), with 'Query raised' when the office has asked the client
-- something. 'Processed' keeps its stored name so existing rows need no change.

BEGIN;

ALTER TABLE public.client_uploads DROP CONSTRAINT IF EXISTS client_uploads_status_check;
ALTER TABLE public.client_uploads ADD CONSTRAINT client_uploads_status_check
  CHECK (status IN ('New', 'In progress', 'Processed', 'Query raised'));

COMMIT;
