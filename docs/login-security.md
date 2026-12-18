# Login security

Staff sign in with their email and password as before. The server then returns a
signed pass, which the app sends with every request in the `x-kaps-session`
header. The server works out who is asking from the pass, never from the address.

- It lasts about a week and ends at 3 am in India.
- It stops at once when the password changes or the account is made Inactive.
- Every route needs it except those in `PUBLIC_ROUTES` at the top of
  `supabase/functions/server/index.tsx` (login, health, the client upload pages and
  the WhatsApp routes, which have their own secret). **A new route is protected
  unless you add it there.**
- In a route, use `c.get('staff')` for the signed-in person and `actingId(c)` for
  who they are acting as. These differ only when an admin has opened a member's
  account.

## Forgotten password

The admin opens Team, Users, Edit, and types a new password. The reset by emailed
code is closed: no email was ever sent, and the server returned the code to whoever
asked for it.

## Who may do what, checked on the server

| Action | Allowed |
| --- | --- |
| Edit, deactivate or delete a staff account, set a password | Admin |
| Add staff | Admin, partner, director (only admin can add those three roles) |
| See everyone's sign-ins | Admin |
| Notifications and phone alerts | The person themselves; admin can also see a member's notifications |
| GST portal logins | Admin, partner, director and the GST desk |

**Not covered yet:** most other role limits (who sees Billing, Clients or GST) are
still decided by the app's screens. The server now knows for certain who is asking,
but a signed-in member of staff with technical skill could still read more than
their screens show, or put another name on a task note.

## Going live

Do it in the evening. Everyone signs in again once.

1. In the Supabase SQL editor, find anyone who would be locked out. Only `Active`,
   spelled exactly like that, may sign in:
   `select name, email, status from users where status is distinct from 'Active';`
2. Push the app and wait for Vercel. It works with the old server too. Do not set
   passwords in Edit User until step 4 is done: the old server would store them
   unscrambled.
3. Run `supabase/migrations/20261218020000_close_public_tables.sql` in the SQL editor.
   Done on 18 December 2026.
4. Deploy the function: `npx supabase functions deploy make-server-0abfa7cf`.
5. Sign in as an admin, a partner and a member of staff, and open a few sections.

To undo, deploy the previous version of the function. The new app works with it.
