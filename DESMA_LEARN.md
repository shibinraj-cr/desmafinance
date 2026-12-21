# DESMA LEARN in the CRM

DESMA LEARN is DESMA's exam-prep app. When a learner says yes to a DESMA
counsellor call there, the app sends DesGro a signed event, and DesGro turns it
into a lead. When the learner changes or withdraws that consent, in the app or
through DesGro, the two stay in step. The contract is DESMA LEARN's
`docs/CRM-HANDOFF.md`. This document is DesGro's half: what the endpoint does,
how to switch it on, and the rules it enforces.

The code is in `src/lib/desma-learn/`.

## Merging applies a migration to production

Merging this to `main` deploys it, and the deploy runs
`prisma/migrations/20261222120000_desma_learn_leads` against the production
database. The migration only adds things:

- one nullable column, `Lead.emailOptedOutAt`;
- three new tables, `DesmaLearnLearner` (with the learner's own name, number
  and address as last sent, for the lead card), `DesmaLearnEvent` and
  `DesmaLearnWithdrawal`;
- one lead source row, **DESMA LEARN** (code `desma_learn`). It is skipped if a
  source with that code or label already exists.

Nothing existing is changed, so the old deployment keeps working while the
migration runs. The endpoint stays off until the secret is set.

## Settings

All three are environment variables on Vercel. Never put them in AppSetting:
the secret is shared with another server, and it belongs only in the two
servers' settings.

| Variable | Use |
| --- | --- |
| `DESMA_LEARN_CRM_SECRET` | The shared secret, the same value as DESMA LEARN's `DESMA_CRM_SECRET`. It must be at least 32 characters (generate one with `openssl rand -hex 32`). If it is unset or shorter, `POST /api/integrations/desma-learn` answers `404` and nothing is sent to DESMA LEARN. |
| `DESMA_LEARN_CRM_SECRET_NEXT` | Optional. Set it only while the secret is being changed. Events signed with either secret are accepted, and DesGro's own calls carry both signatures. On its own it switches nothing on. |
| `DESMA_LEARN_BASE_URL` | DESMA LEARN's origin, for example `https://learn.example.com`. It must be `https`; `http` works only for `localhost`. No user name, password, query or fragment. Withdrawals go to `<base>/api/crm/inbound/withdrawal`. If it is unset, withdrawals wait in the outbox until it is set. |

`CRON_SECRET` (already set) authenticates `/api/cron/desma-learn`, like the
other crons.

## Switching it on

1. Generate the secret and set it in both places: `DESMA_LEARN_CRM_SECRET` on
   DesGro, and `DESMA_CRM_SECRET` on DESMA LEARN.
2. Set `DESMA_LEARN_BASE_URL` on DesGro to DESMA LEARN's origin.
3. On DESMA LEARN, set `DESMA_CRM_ENDPOINT` to
   `https://<DesGro's domain>/api/integrations/desma-learn`.
4. Redeploy DesGro so the new variables are read.
5. Check: an unsigned `POST` to the endpoint should answer `401`. Before step 1
   it answers `404`.

To switch it off, remove `DESMA_LEARN_CRM_SECRET`. The endpoint answers `404`,
and DESMA LEARN keeps retrying from its outbox. A new lead or a consent change
it cannot deliver after 17 tries (about 50 hours) is set aside there until
someone runs `npm run crm:send -- --retry-dead` on DESMA LEARN; a withdrawal is
retried for ever.

To change the secret: set the new value as `DESMA_LEARN_CRM_SECRET_NEXT`, then
change DESMA LEARN to the new value, then move the new value to
`DESMA_LEARN_CRM_SECRET` and remove `_NEXT`.

## The inbound endpoint

`POST /api/integrations/desma-learn` takes one event per request. It is public
(`src/middleware.ts` lets `/api/integrations` through). The signature is the
only credential.

1. The raw body is read as received, at most 256 KiB (`413` if larger).
2. The signature is checked: `X-Desma-Signature: v1=<hex>` must be the
   HMAC-SHA256 of `<X-Desma-Timestamp>.<Idempotency-Key>.<raw body>`. Every
   `v1=` value is compared in constant time, against both secrets while a
   change is under way. A timestamp more than 300 seconds from DesGro's clock
   is refused.
3. Only then is the JSON parsed. The body's `idempotencyKey` and `type` must
   match the `Idempotency-Key` and `X-Desma-Event` headers.
4. The event is applied inside one transaction that holds a lock on the
   learner, so each learner's events are applied one at a time:
   - A key already stored is a repeat. It gets `200 { duplicate: true }` and is
     not applied again.
   - An event is stale, and is stored and ignored, when its `learner.sequence`
     is at or below one already applied for that learner (or refused as under
     18), or below a withdrawal already received for them, whatever became of
     it. A later change that could not be applied (it arrived before its
     learner's lead, which DESMA LEARN dead-lettered and later re-sent with
     `--retry-dead`) does not make the lead stale: a change only adds a channel
     or changes a detail, so applying the older lead never allows more contact
     than the learner agreed to. The lead's timeline says a later change was
     not applied, and the learner's next change brings it up to date.
   - Otherwise it is applied, and the event is stored with what was done. Only
     the key, type, learner id, sequence and outcome are stored, never the body.

| Answer | When |
| --- | --- |
| `200 { ok, duplicate, outcome }` | Taken. `outcome` is `applied`, `stale`, `unknown_learner` (a change or withdrawal for a learner DesGro has no record of, so nothing is applied) or `refused_under_18`. |
| `400 invalid_body` | Signed correctly, but either no learner can be identified (unknown `type`, no `learner.id` or `sequence`, the body disagreeing with its headers), or it is a `lead.requested` that cannot be read (no channel, no usable contact detail). A change or withdrawal for a learner DesGro can identify always gets `200`. |
| `401 invalid_signature` | The timestamp, `Idempotency-Key` or signature is missing or wrong. |
| `401 stale_request` | The signature matches, but the timestamp is outside the 300-second window. |
| `404 not_found` | `DESMA_LEARN_CRM_SECRET` is not set. |
| `413 payload_too_large` | The body is over 256 KiB. |
| `500 server_error` | The database failed. DESMA LEARN retries, and the retry is safe. |

No log line ever holds a contact detail or the body. Logs carry ids, types,
sequences and outcomes only, and for an error only its name and code.

### `lead.requested`

- **Under 18.** Refused unless `ageBasis` is `adult`, or `parent-consent` with
  both a verifier and a verification time. A refusal answers `200` with
  `refused_under_18` (the contract allows `4xx` only for a bad signature).
  Nothing is created, and nobody is contacted. If the learner already has a
  lead, every channel on it is stopped and the timeline says why.
- **One lead per learner.** A learner DesGro already has a lead for (they said
  yes, withdrew everything, then said yes again) gets that lead updated, never a
  second one. It counts as a re-inquiry.
- **The normal dedupe.** A new learner whose number (on either of a lead's two
  number fields) or address is already on a lead is linked to the oldest such
  lead. That lead keeps its source, gets a re-inquiry "via DESMA LEARN" and the
  usual re-inquiry tasks, and the learner's contact details only fill blanks on
  it (a new DESMA LEARN number goes in the second number when that is blank or
  holds the learner's previous one). A Lost lead is **not** revived into
  Re-Marketing: that stage starts the marketing drip, and the learner agreed to
  a call, not to marketing. See "Matched leads" below for which channels may
  be used on it.
- **Otherwise, a new lead.** It has source **DESMA LEARN** and external key
  `desma-learn:<learner id>`, and is born unassigned. Marketing Admins get a
  bell telling them which channels may be used. From there it follows normal
  assignment, and the normal new-lead notifications fire when it is assigned.
- **The WhatsApp intro** is sent only when `whatsapp` is in
  `consent.channels`. For any other learner the lead's `whatsappOptedOutAt` is
  stamped, and the assignment intro (`leadAssignedSkipReason`) is skipped.
- **A channel counts only with its contact detail.** A channel listed in
  `consent.channels` whose contact detail the event does not carry (DESMA
  LEARN scrubs a withdrawn detail) is read as not agreed.
- The consent record, the privacy notice version and language, the age basis,
  and `readinessCoverage` are kept on the learner. The lead page shows the
  coverage as **questions answered per area**: never a score, a level or a
  prediction.

### `consent.changed` and `consent.withdrawn`

Both take effect at once, inside the transaction, and both put a
**CONSENT_CHANGED** entry on the lead's timeline. A change replaces the
allowed channels and updates the contact details (on DESMA LEARN's own lead;
on a matched lead it only fills blanks, as above). A withdrawal removes the
channels it names, and DesGro remembers them as withdrawn
(`DesmaLearnLearner.deniedChannels`) until the learner gives them again. A
change or withdrawal whose channels cannot be read stops **every** channel
until the next readable event. A change whose consent record fails the age
rule is refused like a lead: every channel is stopped.

## The rule every sender follows

On the lead DESMA LEARN made, a channel may be used only when the learner
agreed to it and DesGro has not stopped it. On an existing lead the learner
was matched to, see "Matched leads" below. That decides two stamps on the
lead, which `consent.ts` (`usableChannels`, `planStamps`) keeps in line after
every event:

- `whatsappOptedOutAt` (already honoured, per number, by every automated
  WhatsApp sender);
- `emailOptedOutAt` (new, honoured per address; see `src/lib/email-consent.ts`).

| Sender | Held back by |
| --- | --- |
| Assignment intro (Wabis or Cloud API) | the WhatsApp stamp, when queued and again at send time |
| Study-abroad intro | the WhatsApp stamp, when clicked and again at send time |
| Re-marketing drip | the WhatsApp stamp (campaign stopped), and again at send time, and the learner's purpose (below) |
| Broadcasts | the WhatsApp stamp (recipient skipped, and again at drain), and the learner's purpose (below) |
| Task reminders | the WhatsApp stamp for WhatsApp, the email stamp for email |
| Lead Handling Check | the WhatsApp stamp (`checkAutomatedSend`) |
| Agreement invites | the WhatsApp stamp for WhatsApp, the email stamp for email |
| Bulk email | the email stamp (counted as "no email consent in DESMA LEARN") |
| Lead page **Email** | the email stamp, and the learner's channels |
| Lead page **WhatsApp** (wa.me), Inbox reply, voice note, start a chat | the learner's channels (`not_consented`, 403); on the learner's own lead, only their current DESMA LEARN number, so an old number's thread cannot be used |
| Lead page **Call** | the learner's channels: the dialog still opens, so a call the learner made can be logged, but shows no number to call |
| Mail, WhatsApp and call links on the leads list, My Day, Tasks, the daily lead report and the uncontacted-lead pop-up | the learner's channels (`desmaLearnRules` in `guards.ts`, one query per page): no link for a channel not agreed, and **140/1600 only** next to every call link |

**Purpose.** DESMA LEARN asks only for `counsellor-call`. A learner whose
consent does not name `marketing` is kept out of every marketing send
(`checkAutomatedSend` with purpose `marketing` answers `opted_out`, so a
broadcast skips them and a re-marketing drip stops), on their own lead and on
any lead holding their number. Service messages (the assignment intro, task
reminders, Lead Check) are not affected.

**Matched leads.** When a learner is linked to a lead that was already in the
CRM, the person's existing relationship stands: a channel the learner merely
did not tick in DESMA LEARN keeps that lead's usual rules, and is not stamped.
A channel they withdraw (or that DesGro stops) is stamped and blocked on it,
and if they withdraw every channel, every channel is stopped. The DESMA LEARN
card shows such a channel as **Not ticked (usual rules)**, along with the
learner's own name and current contact details.

**Deleting a lead.** A lead that holds a DESMA LEARN learner's consent record
cannot be deleted (`DELETE /api/crm/leads/[id]` answers `409
desma_learn_lead`): deleting it would lift the protection from every other
lead with the same number or address. Stop contact, or mark it Lost.

A stamp DesGro did not set itself (for example the candidate's own STOP on an
older lead the learner was matched to) is never lifted by a grant in DESMA
LEARN. A refused email says the reason is DESMA LEARN consent.

## Calls

Every call to a DESMA LEARN lead comes from DESMA's TRAI-registered
**140-series or 1600-series** numbers, never from a counsellor's own mobile.
This holds until DESMA's legal review says otherwise in writing. The lead page
shows this rule on the DESMA LEARN card and in the call dialog, and every other
call link to a DESMA LEARN lead is marked **140/1600 only**.

## Withdrawals from DesGro

A learner can also withdraw through DesGro:

- by replying STOP on WhatsApp (`src/lib/wa/mirror.ts`), which withdraws
  WhatsApp. If the stop cannot be recorded, the WhatsApp webhook answers an
  error, so Meta redelivers the STOP and it is tried again. A STOP older than
  the learner's latest WhatsApp grant (an old message redelivered late) is
  ignored;
- by asking a counsellor to stop, who clicks **Stop contact** on the lead page
  for one channel or all of them (`POST /api/crm/leads/[id]/desma-learn/stop`).
  Anyone who may edit the lead may do this.

Contact stops in DesGro at once. The channel goes on the learner's
`stoppedChannels`, the stamps follow, and the timeline says so. A withdrawal is
then queued in `DesmaLearnWithdrawal`. `/api/cron/desma-learn` (every five
minutes) POSTs it to `<DESMA_LEARN_BASE_URL>/api/crm/inbound/withdrawal`:

- It is signed the same way as the inbound events, with both secrets while the
  secret is being changed, at the moment each call goes out (never with the
  time the cron run started).
- The body is `{ learnerId, channels, reason, requestedAt }`, where `reason` is
  `whatsapp-stop` or `counsellor-request`.
- The body and the `Idempotency-Key` are stored, so every retry sends the same
  bytes.
- A counsellor's stop is also tried once at the moment it is made.
- Any `2xx` counts as delivered. Anything else waits 1 minute, then 2, 4, 8
  and so on, up to every 6 hours. A withdrawal is never given up on.
- From 17 failed tries a withdrawal counts as **stuck**. The cron's answer and
  its log say so: alert on `stuck > 0`.
- No redirect is followed, and an answer is waited for at most 10 seconds.

DESMA LEARN confirms with its own `consent.withdrawn` (`via: "crm"`). Until
then the stop stays in force here, whatever older event still arrives.

## Not done yet

- **Purpose.** Marketing is held back until a learner's consent names
  `marketing`, which DESMA LEARN does not ask for yet. Whether it should, and
  for which messages, is for DESMA's legal review.
- **Erasure.** A withdrawn channel's contact detail is blocked, not deleted.
  Retention and erasure are not built yet.
- **Stamps per number.** A learner's stamps apply, per number and per address,
  to every lead holding them, not only the linked lead. This errs towards less
  contact.
