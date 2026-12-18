# Document Vault

Finished documents the office keeps for each client (ITR, GST returns,
certificates). Clients ask for them on WhatsApp and get them automatically.

Client Uploads is the other direction: documents clients send us.

## For staff

Open **Document Vault** in the menu. Admin, partners and directors can use it,
the same people as Client Uploads.

- **Add a document:** choose the client, press **Upload document**, then choose the
  kind and its year or month. Files can be PDF, Word or Excel up to 25 MB, or JPG
  and PNG up to 5 MB.
- **Quarterly GST returns:** file them under the last month of the quarter.
- **Revised returns:** upload the new one. WhatsApp sends the newest.
- **Keep a document from going out:** untick **Client can get it on WhatsApp**.
- **Clients waiting for a document:** what clients asked for that was not here.
  Press **Upload** on the request. Press **Remove** if you dealt with it another way.

## What the client sees

1. They write **Hi** and choose ITR, GST or Other documents.
2. They pick the year, month or document.
3. They are asked for the last 4 characters of the client's PAN. Once right, they
   are not asked again for 30 minutes.
4. The file arrives in the chat.

### When the document is not there

1. The client is told our team has been asked for it.
2. It appears under **Clients waiting for a document**, and staff are notified.
   Asking again does not make a second request.
3. When staff upload it:
   - within 24 hours of the client's last message, it is sent at once;
   - after that, WhatsApp does not allow a free message. The client gets the
     `document_ready` template and receives the file when they reply.

### When nothing is sent

The client is told our team will contact them, and staff are told why:

- The client has no PAN on record.
- The number was not confirmed with **WhatsApp on** (Client Uploads → Upload links).
- The PAN was wrong 3 times. That number is locked for 24 hours.
- WhatsApp could not deliver the file.

## Sign-in

Login returns a signed token, valid for 7 days, and the vault accepts nothing
else. It stops working when the password changes or the account is made inactive.
People already signed in when this goes live must **sign out and in once**.

The rest of the app still identifies staff by the user id in the web address,
which proves nothing. See `SIGNED SESSIONS` in the edge function.

## Going live

Do these in order, after the steps in [whatsapp.md](whatsapp.md):

1. Run `supabase/migrations/20261218010000_add_client_documents.sql` (after
   `20261218000000_add_whatsapp_messages.sql`).
2. Deploy the function: `supabase functions deploy make-server-0abfa7cf`.
3. Push to `main` for the screen.
4. In WhatsApp Manager, create the Utility template **`document_ready`**, English:
   ```
   Dear {{1}}, the document you asked us for is ready: {{2}}. Reply YES to this message to receive it here.

   Thank you,
   KAPS & Co.
   Reply STOP if you do not want these messages.
   ```
   Sample values: `Ramesh Patel`, `ITR for FY 2025-26`

The vault works without WhatsApp. Documents can be added before Meta is ready.

## Where the code is

| Part | File |
|---|---|
| Kinds of document, periods, PAN check | `supabase/functions/server/vault.ts` (kinds repeated in `src/app/utils/clientDocuments.ts`) |
| Routes | DOCUMENT VAULT block in `supabase/functions/server/index.tsx` |
| Sending on WhatsApp | "Documents from the vault" in the WHATSAPP block |
| Screen | `src/app/components/DocumentVault.tsx` |
| Tables and bucket | `supabase/migrations/20261218010000_add_client_documents.sql` |
| Remove everything | `supabase/sql/remove-client-documents.sql` |
