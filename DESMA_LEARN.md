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
  and address as last sent, for the lead card), `DesmaLearnEvent` (no body,
  only the key, type, sequence, outcome and the channels it reported) and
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

0. **First, ship the DesGro Mobile update** (see "DesGro Mobile" below). Do not
   set the secret before it is out to every counsellor's phone.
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
     18). A change is also stale when it is older than a withdrawal already
     received for the learner, whatever became of that.
   - A lead can arrive after later events that could not be applied (they
     came first, while DESMA LEARN had the lead dead-lettered; it is re-sent
     with `--retry-dead`). A later change does not make it stale: a change
     only adds a channel or changes a detail, so applying the older lead never
     allows more contact than the learner agreed to. The timeline says a later
     change was not applied, and the learner's next change brings it up to
     date. A later withdrawal is honoured instead: the lead is applied with only
     the channels that withdrawal left (`DesmaLearnEvent.reportedChannels`),
     the withdrawn ones are recorded as withdrawn, and the timeline says so. If
     it left none, the lead is stale and nothing is made. So the withdrawal is
     never undone, and the learner's request for a call on what is left is
     not lost.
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
  lead. That lead keeps its source and its own details, and gets a re-inquiry
  "via DESMA LEARN" and the usual re-inquiry tasks. The learner's DESMA LEARN
  number and address are **not** copied onto it: they are kept with the
  learner and shown on the card. A Lost lead is **not** revived into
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
on a matched lead only the learner's own record, as above). A withdrawal removes the
channels it names, and DesGro remembers them as withdrawn
(`DesmaLearnLearner.deniedChannels`) until the learner gives them again. A
change or withdrawal whose channels cannot be read stops **every** channel
until the next readable event. A change whose consent record fails the age
rule is refused like a lead: every channel is stopped.

## The rule every sender follows

On the lead DESMA LEARN made, a channel may be used only when the learner
agreed to it and DesGro has not stopped it, and only on the number and address
the learner gave. On an existing lead the learner was matched to, see "Matched
leads" below. That decides two stamps on the lead, which `consent.ts`
(`usableChannels`, `planStamps`) keeps in line after every event:

- `whatsappOptedOutAt` (already honoured, per number, by every automated
  WhatsApp sender);
- `emailOptedOutAt` (new, honoured per address; see `src/lib/email-consent.ts`).

The same rule is also checked per number and per address, with no stamp
needed (`guards.ts`, `usableAt`): `isPhoneOptedOut` (every automated WhatsApp
sender) and `optedOutEmailKeys` (every email sender) refuse a number or
address on which a DESMA LEARN learner involved does not allow the channel. So
a learner's number or address that reaches a lead by hand is still held to
what they agreed. A learner is involved in a lead when they are linked to it,
or it holds their number (either field) or their address, or either of their
lead's.

| Sender | Held back by |
| --- | --- |
| Assignment intro (Wabis or Cloud API) | the WhatsApp stamp, when queued and again at send time |
| Study-abroad intro | the WhatsApp stamp, when clicked and again at send time |
| Re-marketing drip | the WhatsApp stamp (campaign stopped), and again at send time, and the learner's purpose (below) |
| Broadcasts | the WhatsApp stamp (recipient skipped, and again at drain), and the learner's purpose (below) |
| Task reminders | the WhatsApp stamp for WhatsApp, the email stamp for email |
| Lead Handling Check | the WhatsApp stamp (`checkAutomatedSend`) |
| Agreement invites | the WhatsApp stamp for WhatsApp, the email stamp for email |
| Bulk email | the email stamp, and the learner's purpose (below): counted as "DESMA LEARN: no consent to email, or to marketing" |
| Lead page **Email** | the email stamp, and the learner's channels |
| Lead page **WhatsApp** (wa.me), Inbox reply, voice note, start a chat | the learner's channels (`not_consented`, 403); on the learner's own lead, only their current DESMA LEARN number, so an old number's thread cannot be used |
| Lead page **Referral link** WhatsApp share | hidden for a lead a DESMA LEARN learner is involved in through the lead or its number, unless they agreed to WhatsApp and to marketing (the referral message is marketing) |
| Lead page **Call** | the learner's channels: the dialog still opens, so a call the learner made can be logged, but shows no number to call |
| Mail, WhatsApp and call links on the leads list, My Day, Tasks, the daily lead report and the uncontacted-lead pop-up | the learner's channels (`desmaLearnRules` in `guards.ts`, one query per page): no link for a channel not agreed, and **140/1600 only** next to every call link to a lead a learner is involved in through the lead or its number |

A lead that only shares a learner's address (a duplicate with another
number) is ruled by the learner for email alone: its numbers are not the
learner's, so it keeps its call link without the calling rule, its referral
share, and its numbers in DesGro Mobile (`phoneInvolved` on the rule).

**Purpose.** DESMA LEARN asks only for `counsellor-call`. A learner whose
consent does not name `marketing` is kept out of every marketing send
(`checkAutomatedSend` with purpose `marketing` answers `opted_out`, so a
broadcast skips them and a re-marketing drip stops), on their own lead and on
any lead holding their number. Bulk email, a mass send, skips their address
and any address of their lead the same way, and the lead page offers no
referral WhatsApp share. Service messages (the assignment intro, task
reminders, Lead Check, a one-to-one email) are not affected.

**Matched leads.** When a learner is linked to a lead that was already in the
CRM, the person's existing relationship stands on the details that lead
already held: a channel the learner merely did not tick in DESMA LEARN keeps
that lead's usual rules, and is not stamped. A channel they withdraw (or that
DesGro stops) is stamped and blocked on it, and if they withdraw every
channel, every channel is stopped. The DESMA LEARN card shows such a channel
as **Not ticked (usual rules)**, along with the learner's own name and current
contact details.

The learner's DESMA LEARN number and address are a different matter: they
gave them for the channels they ticked, and for nothing else. They are never
copied onto the matched lead. Unless one was already on the lead when it was
matched (`DesmaLearnLearner.sharedPhoneE164`, `sharedEmailKey`), it may be
used only for the ticked channels, by hand or by any automation, even if a
consultant later types it onto the lead. The card says so.

A counsellor's **Stop contact** on a matched lead works for a **Not ticked
(usual rules)** channel too, and **Stop all contact** stops every channel at
once, the usual ones included. A WhatsApp STOP holds WhatsApp back the same
way. A channel the learner never ticked is held back in DesGro only
(`deniedChannels`, shown as **Stopped**) until the learner gives it in DESMA
LEARN; DESMA LEARN has nothing to withdraw for it, so it is told only about the
channels the learner ticked (a stop of everything is sent as `"all"`). The
confirmation says which: a ticked channel is withdrawn in DESMA LEARN too, a
usual-rules one is stopped in DesGro only.

Because DESMA LEARN never hears of such a stop, DesGro keeps when it was made
(`DesmaLearnLearner.stoppedHereAt`). Only a grant made after it gives the
channel back. A grant made before it that reaches DesGro late (the learner
ticked WhatsApp, the change was delayed, and meanwhile a counsellor stopped
the usual-rules WhatsApp) leaves the stop in force: the channel becomes one of
DesGro's own stops (`stoppedChannels`), DESMA LEARN is told then, and the
timeline says so, just as if the change had arrived first.

A WhatsApp STOP stamps the number that sent it (the mirror's own opt-out).
When the STOP came from the learner (their own lead, or the number they gave
DESMA LEARN), the hand-off takes that stamp over, so their own later "yes" to
WhatsApp lifts it. A STOP from another number on a matched lead (a family
number) stays that number's opt-out: a grant in DESMA LEARN covers only the
learner's own number and never lifts it.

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
call link to a DESMA LEARN lead is marked **140/1600 only**. A lead that only
shares a learner's address is not a DESMA LEARN lead for calls: its number is
not the learner's.

## DesGro Mobile

The DesGro Mobile app (Expo, `mobileapp/`, not in this repository) does not
know these rules yet. It dials `tel:` from the counsellor's own phone, and when
`POST /api/crm/leads/[id]/comms` refuses a WhatsApp (`403 not_consented`) it
opens `wa.me` to the same number anyway. **An app update (OTA) is a blocker:
ship it before `DESMA_LEARN_CRM_SECRET` is set.** The update must:

- read `desmaLearn` (lead id → `{ allowed, phoneInvolved }`: the channels
  that may be used, and whether a learner is involved through the lead or its
  number) from `GET /api/crm/leads`, and from each queue row of
  `GET /api/crm/lead-report`, and `desmaLearn` from `GET /api/crm/leads/[id]`;
- show no Call or WhatsApp button for a channel not in `allowed`;
- show the 140/1600 calling rule on every lead with `phoneInvolved`, and never
  dial one from the counsellor's own phone while that rule stands;
- treat `403 not_consented` as final: no `wa.me` fallback.

Until then the server holds the line (`src/lib/desma-learn/mobile.ts`). For a
request with the app's bearer token, a lead a DESMA LEARN learner is involved
in through the lead or its number comes back without its numbers, and any
lead a learner is involved in without its address unless email may be used,
from `GET /api/crm/leads`, `GET /api/crm/leads/[id]`,
`GET /api/crm/lead-report` (queue rows), and the thread number from
`GET /api/crm/leads/[id]/wa` and `GET /api/crm/wa/conversations/[id]`.
Without a number the app offers no Call or WhatsApp for the lead. Replies
from the app's own WhatsApp thread go through DesGro, which checks consent.
The web is not affected.

## Withdrawals from DesGro

A learner can also withdraw through DesGro:

- by replying STOP on WhatsApp (`src/lib/wa/mirror.ts`), which withdraws
  WhatsApp. If the stop cannot be recorded, the WhatsApp webhook answers an
  error, so Meta redelivers the STOP and it is tried again. A STOP older than
  the learner's latest WhatsApp grant (an old message redelivered late) is
  ignored. Meta gives a message's time in whole seconds, rounded down, so a
  STOP with a whole-second time counts as sent at the end of that second
  (`stopTimeOf`): a grant made within that same second neither makes the STOP
  look old nor lifts a stop held here. The withdrawal is still due at once;
  its `requestedAt` is that end of the second;
- by asking a counsellor to stop, who clicks **Stop contact** on the lead page
  for one channel, or **Stop all contact**
  (`POST /api/crm/leads/[id]/desma-learn/stop`). Anyone who may edit the lead
  may do this. On a matched lead this also covers channels the learner never
  ticked (see "Matched leads").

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
- **DesGro Mobile.** The app update above is not part of this change.
