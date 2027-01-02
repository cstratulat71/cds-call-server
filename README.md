# CDS Call Server

Single-file Node server (`server.js`) for the CDS call portal.

## Render environment variables

Set these on the Render web service. Do not put keys or passwords in the repo.

Required for persistence and admin login:

- `SUPABASE_URL` — Supabase project URL
- `SUPABASE_SERVICE_ROLE` — Supabase service role key (server-side only)
- `ADMIN_EMAIL` — admin login email (defaults to `cstratulat71@gmail.com` if unset)
- `ADMIN_PASSWORD` — admin login password. If this is missing, admin login is disabled. The admin password is never stored in Supabase or on disk.

Required for calls, summaries, and recordings:

- `XAI_API_KEY`
- `TWILIO_ACCOUNT_SID`
- `TWILIO_AUTH_TOKEN`
- `TWILIO_FROM_NUMBER` (optional fallback From number)
- `YOUR_MOBILE_NUMBER` (global summary SMS fallback)
- `TRANSFER_NUMBER` (optional)

Optional: `XAI_SUMMARY_MODEL` (defaults to `grok-4.7`).

Optional for call summary emails:

- `BREVO_API_KEY` — Brevo transactional API key. If this is missing, summary emails are skipped and calls, SMS, and recordings keep working.
- `EMAIL_FROM` — sender email, defaults to `hello@cdscalls.com`
- `EMAIL_FROM_NAME` — sender name, defaults to `CDS Call Services`

Required for Stripe subscription checkout (sandbox first; switch to live by changing these values only):

- `STRIPE_SECRET_KEY` — Stripe secret key. Prefer a restricted key (`rk_`) with Checkout Sessions, Customers, Billing Portal, and webhook-related read access. Never commit this value.
- `STRIPE_WEBHOOK_SECRET` — signing secret for `POST /stripe-webhook`
- `STRIPE_PRICE_STARTER` — Price ID for Starter ($39/month, 200 minutes)
- `STRIPE_PRICE_BUSY` — Price ID for Busy ($59/month, 300 minutes)
- `STRIPE_PRICE_PRO` — Price ID for Pro ($99/month, 600 minutes)

Optional:

- `FORMSPREE_SIGNUP_URL` — defaults to `https://formspree.io/f/xkjbylpn`

If Stripe checkout is not configured, `POST /checkout` returns 503 and the rest of the server keeps working.

Customer portal logins are stored on each `customers` row inside `data.login` (`email`, `password_hash`, `role`). After deploy, re-save each customer with `POST /set-prompt` including `email` and `password` so they can log in.

If `SUPABASE_SERVICE_ROLE` is missing, the server logs a warning and falls back to local `customers.json`. That fallback is for local development only; Render restarts wipe local files.

### Phone numbers

Customer phone numbers are stored and looked up in E.164 form (`+1XXXXXXXXXX`). `19452125796`, `+19452125796`, and `1 9452125796` all resolve to the same customer. Local US input such as `2143931227` or `(214) 393-1227` is stored as `+12143931227`. Summary SMS and transfer numbers are normalized the same way, including values that were saved with a leading space instead of `+`. On startup, and again when an admin opens **Customers**, the server merges any leftover non-E.164 duplicate rows into the `+` row and rewrites `summary_mobile` and `transfer_number` to E.164 even when a customer has no duplicate. Profile edits from the duplicate are kept, while the original row's calls, recordings, and `data.login` stay in place. The leftover duplicate row is then deleted.

Admin users can delete a customer from **Customers** or from that customer's view page. Delete requires the admin session and a confirmation prompt.

### Email for call summaries, website, and AI website knowledge

Every customer portal **Settings** page, including the admin account and the admin **Customers** editor, has an **Email for call summaries** field. This is the address that receives the call result after a handled call. It is optional: if it is empty, no email is sent. The field is separate from the login email. For existing customers the login email is shown only as a placeholder and is not saved unless someone enters and saves an address.

After `SUMMARY_READY` processing, and for transferred calls when a summary or recording exists, the server emails that address through the Brevo transactional API. This includes Elastic SIP Trunk numbers, which have no Twilio recording callback: the same `SUMMARY_READY` path saves the call, sends the SMS, and queues the email. The subject is `New call from <caller number> - <business name>`. The body includes the caller number, the call time in the customer's timezone when one is stored and otherwise labelled UTC, the AI summary, fuller transcript details when available, and the recording. If the Twilio MP3 is ready and under about 8 MB it is attached. If the recording is larger or not ready yet, the email links to the portal calls page. Recordings can arrive late, so the server waits for the existing recording callback or lookup and sends the email once the recording is attached. After the last recording lookup, or after about 11 minutes, it sends without the attachment if the recording is still missing. Pending emails are resumed after a restart. Render logs include `Summary email decision` lines for `queued`, `skipped-no-address`, `skipped-no-key`, `waiting-for-recording`, and `sending`, plus the Brevo status and response body. Email failures are logged and never interrupt call handling or the summary SMS.

Every **Profile** page, and the admin **Customers** editor, has a **Website** field. The server adds `https://` when the scheme is missing and accepts only `http` or `https` URLs.

When a website is saved, or when someone uses **Refresh from website**, the server fetches the homepage and up to four same-domain pages that look like about, services, pricing, contact, FAQ, or hours. Fetches use a timeout, a size limit, a normal browser user agent, and SSRF checks that block non-http schemes and private or localhost addresses. The HTML is reduced to text and summarized with the existing `XAI_API_KEY` chat API into a factual **Business knowledge** block of up to 2500 characters. The summarizer is instructed not to invent details.

The summary is stored on the customer as `data.website_summary` and `data.website_fetched_at`. The owner's custom prompt text stays unchanged. On each incoming call, the server appends `Business knowledge (from the business website; use it to answer questions, and if something isn't covered, offer to take a message): ...` when a summary exists.

`SUMMARY_READY` and `TRANSFER_NOW` stay in the owner prompt. If the website fetch or summary fails, the website and other fields are still saved, the portal shows a friendly error, and the prompt used on calls is left unchanged.

`POST /set-prompt` also accepts optional `website` and `summary_email`. `business_email` is accepted as an alias for `summary_email`. When a website is given, the same fetch and summary run after the save so onboarding is not blocked. The new customer values live in the existing `customers.data` jsonb, so no Supabase schema change is required.

### Supabase `customers.number` uniqueness

Upserts use `POST /rest/v1/customers?on_conflict=number` with `Prefer: resolution=merge-duplicates,return=minimal`. `number` must be a primary key or have a unique constraint.

Check existing constraints:

```sql
SELECT conname, pg_get_constraintdef(oid)
FROM pg_constraint
WHERE conrelid = 'public.customers'::regclass;
```

If `number` is not already `PRIMARY KEY` or `UNIQUE`, run:

```sql
ALTER TABLE public.customers
  ADD CONSTRAINT customers_number_unique UNIQUE (number);
```

## Call summaries

When a call reaches `SUMMARY_READY`, or when the caller hangs up after speaking, the server asks xAI for a short plain-text summary and texts it from the called customer number. The SMS is GSM-7 and capped at 306 characters, in the form `<Business name> call: <short summary>` (or `call (ended early)`). If the model call fails, a trimmed caller transcript is sent instead.

The portal Summary column shows that short summary. The full transcript is stored on the call and shown under **Full transcript**. `SUMMARY_READY` and `TRANSFER_NOW` are stripped from stored text. If the call ends with no caller speech, the portal logs `Missed/hung up - no message` and no SMS is sent.

Existing `XAI_API_KEY` is used for the summary request. Optional `XAI_SUMMARY_MODEL` defaults to `grok-4.7`. No new Render settings are required.

## Recordings

Each portal call should show a **Play** link for that call's recording.

Twilio recording status callbacks do **not** include `To`. `POST /recording` therefore:

1. Accepts `RecordingStatus=completed` (or a missing status).
2. Looks up `Calls/{CallSid}` with `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN`.
3. Extracts the E.164 number from `to` (`+1…` or `sip:+1…@…`).
4. Attaches the recording to the most recent call for that number that still has no recording and whose time is within about 15 minutes of the Twilio call start. If none match, it creates `{ time, summary: '(no summary)', recording }`.
5. Stores `recordingSid` and `callSid`. The same `RecordingSid` is never attached twice.
6. Always returns 200.

Elastic SIP Trunk numbers (for example Inter Jump `+19452125796`) do not send a recording callback. When a call summary is saved, the server stores both the display time and an ISO timestamp, then retries a Twilio lookup at about 60 seconds, 3 minutes, and 10 minutes. That lookup lists recent calls whose `to` contains the number and attaches completed recordings with the same matcher.

The portal never links to raw `api.twilio.com` URLs. **Play** goes to `GET /recordings/:recordingSid`, which requires the existing session login, checks that the user is an admin or owns that number, and streams the mp3 from Twilio.

Each call row also has a **Delete** button. After confirmation, `POST /delete-call` removes that call from the customer's stored history and, when Twilio credentials are set, deletes the recording through the Twilio REST API. If the Twilio delete fails, the history entry is still removed and the error is logged. Customers can delete only their own calls. Admins can delete a call while viewing that customer. Calls are identified by a stable `id`, not by list position.

No extra Render or Twilio settings are required if recording is already enabled on the TwiML Dial (`recordingStatusCallback` → `/recording`) and on the SIP trunk, and the existing Twilio credentials are set.

## Stripe subscription billing

New customers choose a plan on cdscalls.com, then `POST /checkout` stores the full signup payload and sends them to Stripe Checkout. Checkout is subscription mode with a 14-day trial, `payment_method_collection=always`, and the signup email prefilled. After Checkout succeeds, Stripe calls `POST /stripe-webhook`. The server verifies the signature, forwards the original signup fields to Formspree with `_subject` `New signup — CDS` plus `stripe_customer_id` and `stripe_subscription_id`, and records those Stripe IDs so they can be linked to the customer once onboarding creates the portal login. Matching by login email is enough. A webhook retry does not forward the same signup twice.

`customer.subscription.deleted` and `invoice.payment_failed` are logged. If a matching customer exists, the server sets `data.billing_status` to `canceled` or `past_due`. Phone lines are not disabled automatically.

Customers with a stored `stripe_customer_id` see **Manage billing** in the portal. That link opens a Stripe Billing Portal session. The link is hidden when the customer has no Stripe customer ID.

The marketing site form should post to this server:

```html
<form id="package-form" action="https://cds-call-server.onrender.com/checkout" method="POST">
```

Create the Stripe webhook endpoint `https://cds-call-server.onrender.com/stripe-webhook` and subscribe to:

- `checkout.session.completed`
- `customer.subscription.deleted`
- `invoice.payment_failed`

### Supabase `pending_signups`

Run this in the Supabase SQL editor before enabling checkout. The service role key bypasses RLS; keep RLS enabled so the anon key cannot read signup payloads.

```sql
create table if not exists public.pending_signups (
  id text primary key,
  email text not null,
  payload jsonb not null,
  status text not null default 'pending',
  stripe_customer_id text,
  stripe_subscription_id text,
  billing_status text,
  forwarded_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists pending_signups_email_idx
  on public.pending_signups (email);

create index if not exists pending_signups_stripe_customer_idx
  on public.pending_signups (stripe_customer_id);

create index if not exists pending_signups_stripe_subscription_idx
  on public.pending_signups (stripe_subscription_id);

alter table public.pending_signups enable row level security;
```

If `SUPABASE_SERVICE_ROLE` is missing, pending signups fall back to local `pending-signups.json`. That fallback is for local development only.
