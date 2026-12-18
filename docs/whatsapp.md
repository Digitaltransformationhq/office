# WhatsApp messages to clients

The office sends clients WhatsApp messages through **Meta's WhatsApp Business
Cloud API**. The messages come from the firm's own WhatsApp number, with
no staff phone involved.

## What it does

- **Send on WhatsApp** (Client Uploads → Upload links). Sends the client their
  upload link. Before this, the button only opened WhatsApp on your phone with
  the text filled in.
- **Automatic upload reminders.** These go to clients who have not confirmed last
  month's documents:
  - **2nd to 5th of the month:** one *reminder* ("please upload by 5 Dec").
  - **6th to 10th:** one *overdue* message.
  - Each client gets each message at most once a month. Clients who confirmed
    ("I've sent everything") or whose month staff closed are skipped.
- **Delivery and replies.** Each client row shows the last message and its status
  (sent / delivered / read / not delivered). **History** shows the whole
  conversation. When a client replies, whoever holds an open task for them gets
  a notification. If nobody does, partners and admin get it.
- **The "Hi" menu.** See [below](#the-hi-menu).
- **Consent.** No message we start is sent to a client until staff press **WhatsApp on**,
  confirm the number and confirm the client agreed. If a client replies **STOP**,
  their WhatsApp is switched off automatically. **START** turns it back on.

STOP and START apply to every client registered with that phone number.

### The "Hi" menu

When a client writes **Hi**, **Hello**, **Namaste**, **menu** or similar, they get a
list to tap:

| Option | What happens |
|---|---|
| ITR | They pick a year and get the file. |
| GST | They pick GSTR-1 or GSTR-3B and a month, or the GST certificate, and get the file. Other queries go to staff. |
| Other documents | They pick from the other documents we have for them, or ask for something else. |
| Upload documents | They get their upload link. If they have no active link, staff are notified. |
| Talk to staff | Staff are notified to contact them. |

- Files come from the [Document Vault](document-vault.md), after a PAN check. If the
  document is not there, staff are asked for it and it is sent once uploaded.
- If several clients share the phone number, it asks which one first.
- Any other message gets no automatic answer and goes to staff, as before.
- A number not in the client list gets a short note asking who they are. It learns
  nothing about any client.
- A client who replied STOP gets no menu until they reply START.
- Photos and files sent on WhatsApp are not saved. Ask for them by upload link.
- It answers a number at most 30 times an hour, and leaves messages that arrive
  more than an hour late to staff.

The options and wording are in `supabase/functions/server/waMenu.ts`. Test with
`node scripts/test-whatsapp-menu.mjs`.

The rules for *who* is messaged live in `supabase/functions/server/index.tsx`
(the WHATSAPP block):

| Setting | Value |
|---|---|
| `UPLOAD_CUTOFF_DAY` | 5 |
| `UPLOAD_REMINDER_FROM_DAY` | 2 |
| `UPLOAD_OVERDUE_UNTIL_DAY` | 10 |

## Setup

### 1. Meta (done by the firm, about 1–2 weeks)

1. **Business portfolio.** Create one at business.facebook.com and complete
   **Business verification** (GST certificate or Udyam registration, plus
   proof of address).
2. **App.** At developers.facebook.com → My Apps → Create app → type
   **Business** → add the **WhatsApp** product.
3. **Phone number.** In WhatsApp → API Setup, add the firm's number. It must not
   be in use on the WhatsApp app, or it must be onboarded through
   "coexistence". Note:
   - the **Phone number ID**
   - the **WhatsApp Business Account ID**
4. **Permanent token.**
   - Go to Business Settings → Users → **System users** → Add, with the Admin
     role.
   - Assign it the app and the WhatsApp account, with full control.
   - **Generate token** with `whatsapp_business_messaging` and
     `whatsapp_business_management`. Set it to never expire.
   - Do not use the 24-hour token from the API Setup page.
5. **App secret.** Find it in App settings → Basic → App secret.
6. **Templates.** In WhatsApp Manager → Message templates, create these three
   templates, and `document_ready` from [document-vault.md](document-vault.md):
   - **Category:** Utility
   - **Language:** English (`en`)
   - Copy the name and body **exactly**. The body text is also in
     `WA_TEMPLATES` in the edge function.

   **`document_upload_link`**
   ```
   Dear {{1}}, please use this secure link to send us your sales and purchase invoices, bank statements and other documents. You can upload any time during the month, from your phone or computer: {{2}}

   Thank you,
   KAPS & Co.
   Reply STOP if you do not want these messages.
   ```
   Sample values: `Ramesh Patel`, `https://office.kapsca.in/upload/abc123`

   **`document_upload_reminder`**
   ```
   Dear {{1}}, this is a reminder to upload your documents for {{2}} by {{3}}. Once everything is uploaded, please tap "I've sent everything" on the page. Your secure link: {{4}}

   Thank you,
   KAPS & Co.
   Reply STOP if you do not want these messages.
   ```
   Sample values: `Ramesh Patel`, `Nov 2026`, `5 Dec 2026`, `https://office.kapsca.in/upload/abc123`

   **`document_upload_overdue`**
   ```
   Dear {{1}}, we have not yet received confirmation that all your documents for {{2}} are uploaded. They were due by {{3}}. Please upload them as soon as possible using your secure link: {{4}}

   Thank you,
   KAPS & Co.
   Reply STOP if you do not want these messages.
   ```

   If Meta asks for changes and you change the wording, change `text` in
   `WA_TEMPLATES` to match. If you change a template's name, change `name`
   there too.

### 2. Database

Run `supabase/migrations/20261218000000_add_whatsapp_messages.sql`, in the
Supabase SQL editor or with `supabase db push`, then
`20261218010000_add_client_documents.sql` for the Document Vault. **Run this before deploying the
function**, because the Upload links tab reads the new columns.

### 3. Secrets

```
supabase secrets set WHATSAPP_TOKEN=<permanent token>
supabase secrets set WHATSAPP_PHONE_NUMBER_ID=<phone number id>
supabase secrets set WHATSAPP_APP_SECRET=<app secret>
supabase secrets set WHATSAPP_VERIFY_TOKEN=<any long random text>
supabase secrets set WHATSAPP_SHARED_SECRET=<another long random text>
```

Optional:

| Secret | Default | What it sets |
|---|---|---|
| `WHATSAPP_DAILY_LIMIT` | 250 | Raise it when Meta raises your limit. |
| `WHATSAPP_API_VERSION` | `v23.0` | Graph API version. |
| `WHATSAPP_TEMPLATE_LANGUAGE` | `en` | Language code of the templates. |
| `APP_URL` | `https://office.kapsca.in` | Where upload links point. |

### 4. Deploy both functions

```
supabase functions deploy make-server-0abfa7cf
supabase functions deploy whatsapp-webhook --no-verify-jwt
```

Then push to `main` for the frontend.

### 5. Webhook (in the Meta app)

1. Go to WhatsApp → Configuration → Webhook → Edit:
   - **Callback URL:**
     `https://pgdqftqcnbioyxfushuq.supabase.co/functions/v1/whatsapp-webhook`
   - **Verify token:** the value of `WHATSAPP_VERIFY_TOKEN`.
2. Under Webhook fields, **subscribe to `messages`**. This one field carries
   both delivery reports and replies.

### 6. Daily reminders

Open `supabase/sql/schedule-whatsapp-reminders.sql`. Put your
`WHATSAPP_SHARED_SECRET` in place of `<WHATSAPP_SHARED_SECRET>`, then run it in
the SQL editor. It runs every hour from 10:00 to 17:00 India time. On days
outside the 2nd–10th it does nothing.

## Trying it out

1. Before business verification, Meta only lets you message the test numbers
   listed in API Setup. Add your own phone there.
2. In Client Uploads → Upload links, find a test client and press **WhatsApp on**
   with your number. Then press **Send on WhatsApp**. The row should go
   *sent* → *delivered* → *read*.
3. Reply from your phone. A notification arrives, and **History** shows the reply.
4. To run the reminders by hand on a reminder day:
   ```
   curl -X POST https://pgdqftqcnbioyxfushuq.supabase.co/functions/v1/make-server-0abfa7cf/whatsapp/run-reminders \
     -H "Authorization: Bearer <anon key>" -H "x-whatsapp-secret: <WHATSAPP_SHARED_SECRET>"
   ```
   The response shows how many were due, how many were sent, and how many failed.

## Costs and limits

- Meta charges per delivered template message. Utility messages cost much less
  than marketing ones. Check the current India rate on Meta's pricing page.
- Since 1 October 2026, Meta's developer pricing page gives each number 1,000 free
  replies a month (messages sent within 24 hours of the client's last one, which
  includes the "Hi" menu). Further ones are charged, and so are templates sent in
  that window. Check the current India rate card.
- Staff cannot type a reply in this app yet: answer from the WhatsApp Business app,
  or ask for a reply box to be added.
- A new number may message about 250 different clients a day. The app stops at
  `WHATSAPP_DAILY_LIMIT`. Reminders it could not send go out on the next hourly
  run.

## Where the code is

| Part | File |
|---|---|
| Sending, reminders, processing Meta's events | WHATSAPP block at the end of `supabase/functions/server/index.tsx` |
| "Hi" menu: options and wording | `supabase/functions/server/waMenu.ts` |
| Webhook (signature check, passes events on) | `supabase/functions/whatsapp-webhook/index.ts` |
| Table and client columns | `supabase/migrations/20261218000000_add_whatsapp_messages.sql` |
| Hourly job | `supabase/sql/schedule-whatsapp-reminders.sql` |
| Staff screen | `UploadLinks` in `src/app/components/ClientUploads.tsx` |
| Remove everything | `supabase/sql/remove-whatsapp.sql` |

## Adding another message (e.g. GST due-date reminders)

1. Create and get approval for a new Utility template in WhatsApp Manager.
2. Add it to `WA_TEMPLATES`.
3. Call `waSendTemplate(...)` from a new route or job. Give it a `ref` such as
   `gst-3b:2026-11` so it goes once per client.
