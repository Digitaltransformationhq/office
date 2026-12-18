# Client Uploads

Clients send sales and purchase invoices, bank statements and other documents
through a private link. Staff see the files in **Client Uploads** and on the
client's tasks.

This is separate from the **Document Register** (formerly Docs Manager). That
register logs papers handed over at the office and stores no files.

## How it works

- **One link per client:** `https://<app>/upload/<token>`. No login. Create it in
  Client Uploads → Upload links, then copy it or send it by WhatsApp.
- On the link page the client picks the **month**, the **kind of document**
  (sales, purchase, bank, expense, other) and the **files**: PDF, photos, Excel,
  Word, CSV or ZIP, up to 25 MB each. The link lets them upload. It never lets
  them see or download files.
- **Month folders.** Every upload goes into that client's folder for the month,
  so invoices sent through the month gather in one place. In the first week of
  a month the client must choose between last month and this month.
- **"I've sent everything for <month>".** The client presses this when the month
  is complete. They are asked to do it by the **5th of the next month**
  (`CUTOFF_DAY` in `src/app/utils/clientUploads.ts`). After that date an
  unconfirmed month shows as *Awaiting client confirmation*.
- **Staff close the month** once the work is done or the return is filed. A file
  that arrives after the client confirmed or staff closed the month is flagged
  **Late**.
- **Duplicates.** The browser fingerprints each file (SHA-256). If the client
  sends the same file again, they are warned and can still send it. Staff then
  see "Same file sent before".
- **Each file moves through steps**, with one button for the next step:
  **New** → *Start processing* → **In progress** → *Mark completed* →
  **Completed**. *Raise query* (on New or In progress) records what was asked
  of the client and sets **Query raised**; *Resume processing* carries on
  once they answer. *Undo* takes a completed file back to In progress.
  (Stored as `Processed`; shown as Completed.) **View** opens the file in a
  window on the page with the same buttons and Previous / Next. From a task's
  details, a file can be pinned to that task.
- **Notifications** go to whoever holds an open task for the client. If nobody
  does, they go to partners and admin. There is one notification per client,
  updated with the count, not one per file.

## Who sees what

**For now, only admin, partners and directors can open Client Uploads.** To open
it to more staff, add their roles to `CLIENT_UPLOADS_ROLES` in **both**
`src/app/utils/roles.ts` and the edge function, then deploy both. Once opened:

- **Partners, directors and admin:** every client. Only they can replace a link
  or switch one off.
- **Other staff:** the clients they have (or had) a task for. They can create a
  client's first link and share it.

## Setup (once)

1. Run `supabase/migrations/20261209000000_add_client_uploads.sql`, then
   `20261210000000_client_uploads_in_progress.sql` (Supabase SQL
   editor, or `supabase db push`). It creates three tables and the private
   `client-uploads` storage bucket.
2. Deploy the edge function: `supabase functions deploy make-server-0abfa7cf`.
3. Deploy the frontend (push to `main`).

To remove the feature completely, see `supabase/sql/remove-client-uploads.sql`.

## Where the code is

| Part | File |
|---|---|
| Client's page | `src/app/components/ClientUploadPage.tsx` (routed in `src/main.tsx`) |
| Staff screen | `src/app/components/ClientUploads.tsx` |
| File list (shared) | `src/app/components/ClientUploadFileList.tsx` |
| On a task | `src/app/components/TaskClientUploads.tsx` in `TaskDetailsModal.tsx` |
| Rules: months, cut-off, file types | `src/app/utils/clientUploads.ts` |
| Server | the CLIENT UPLOADS block at the end of `supabase/functions/server/index.tsx` |

## WhatsApp

Upload links can be sent on WhatsApp, and clients who have not confirmed
last month get automatic reminders. See `docs/whatsapp.md`.

## Not built yet

- Login-based client portal and mobile app screen.
- Reading invoice details (GSTIN, amount) out of the files.
