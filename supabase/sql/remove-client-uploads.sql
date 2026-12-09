-- Removes Client Uploads completely, putting the database back as it was before
-- supabase/migrations/20261209000000_add_client_uploads.sql.
--
-- Run in the Supabase SQL editor ONLY if the feature is being abandoned. This
-- deletes every uploaded-file record; it cannot be undone.
--
-- First empty the `client-uploads` bucket: Supabase Dashboard -> Storage ->
-- client-uploads -> select all -> Delete. (Supabase does not allow deleting
-- stored files from SQL.) Then run this.

BEGIN;

DROP TABLE IF EXISTS public.client_upload_periods;
DROP TABLE IF EXISTS public.client_uploads;
DROP TABLE IF EXISTS public.client_upload_links;

-- Fails if the bucket still holds files; empty it first (see above).
DELETE FROM storage.buckets WHERE id = 'client-uploads';

COMMIT;
