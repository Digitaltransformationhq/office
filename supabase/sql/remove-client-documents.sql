-- Removes the Document Vault. Undoes
-- supabase/migrations/20261218010000_add_client_documents.sql.
--
-- Run ONLY if the feature is being abandoned: every document record is deleted
-- and cannot be recovered. First empty the `client-documents` bucket (Supabase
-- Dashboard -> Storage -> client-documents -> select all -> Delete).

BEGIN;

DROP TABLE IF EXISTS public.whatsapp_checks;
DROP TABLE IF EXISTS public.client_document_requests;
DROP TABLE IF EXISTS public.client_documents;

-- Fails if the bucket still holds files; empty it first (see above).
DELETE FROM storage.buckets WHERE id = 'client-documents';

COMMIT;
