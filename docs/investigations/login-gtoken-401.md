# The 2FA loop: a `gtoken` mismatch read as an expired token

**Where the work lands:** [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk), in two places. Nothing
in this repo changes — the app's behaviour is correct given what the SDK tells it, and compensating
here is the "patched around" that [`AGENTS.md`](../../AGENTS.md) forbids.

**Status: confirmed on hardware; fixed in the SDK on `claude/anker-eufy-diagnostics-5cd540`, awaiting
review.** Defect 2 reproduces with one command and no account, was then observed firing on a real
device (below), and now has a regression test that fails against the old classifier with exactly that
symptom. Defect 1 is fixed in the narrow form described under its heading — which is safe to ship
ahead of the capture, because it changes nothing on an account whose two ids agree. Whether any
account's ids actually differ is still uncaptured; the SDK now logs the comparison, so the next
report settles it.

## Confirmation (2026-09-16): reached by a clean EU login with no 2FA

The re-check the 2026-09-12 correction asked for has arrived — a user diagnostics report from
v0.8.0 on a Homey Pro (Early 2023), Homey v13.5.1-rc.4, log ID `43d55644`. **Both defects are
reachable, and nothing was masking them.**

```
[sdk] [mega] region: eu-pr domain: mega-eu-pr.eufy.com     ← routed correctly, EU account
[sdk] [mega] login resp keys: ab_code,ap_cloud_user_id,…,user_id,…
[sdk] [mega] captcha/fa: {"fa_info":{"info":"","step":0}}  ← no challenge; signed in first try
[session] → ok
[session] expired, re-authenticating /app/house/get_house_list failed (401/401):
          token = <redacted>, gtoken not equal userid error   ← 1.0s later
[session] → reauth
```

The country is right, the region is right, and there is no 2FA anywhere in the run — so this is not
the stale-credentials failure of 2026-09-12 wearing a different hat. A sign-in that gets everything
right still cannot make one authenticated call.

What this settles, and what it does not:

- **Defect 1 is reachable.** The 401 is what a correctly-routed login hits, on its first `/app/*`
  call. The paragraph below that downgraded it to "no longer known to be reachable" is withdrawn.
- **Defect 2 fired, on hardware, as predicted.** `tokenRejected()` read `token = …, gtoken not equal
  userid error` as an expired credential and cleared a healthy session. The wildcard spanning the
  echoed token is not a paper finding.
- **Both id fields are present** in the login response — `ap_cloud_user_id` *and* `user_id`, in the
  same `login resp keys:` line. That is the precondition for the `??` chain picking the wrong one.
  The SDK logs keys, not values, so **whether the two differ is still uncaptured**; that remains the
  one thing standing between this and a fix. Logging the two ids (or their equality) beside that line
  would close it.

### The symptom has changed shape, and it hides better

The 2026-09-12 log ended in a visible 2FA loop, which at least announced itself. Here the device
identity is already trusted, so the re-auth succeeds silently and the loop never becomes visible.
What the user gets is an app that signs in, reports `ok`, and then has no devices — with nothing in
the interface to say why. The report attached to this log said only "groeten van. leon".

### The SDK's hold-off warning blames the wrong thing

Forty-nine seconds after the first token, the run ends on:

```
[sdk] warn: [mega] token rejected 48s after the last replacement — holding off 60s. another client
may be signed in with the same account and device identity, and each login displaces the other;
give each client its own openudid
```

The hold-off itself is right and is what keeps this run from becoming the 2026-09-12 loop. **Its
explanation is wrong here, and the remedy it names is one the app already applies** — Homey has had
its own generated `openudid` since `lib/identity.ts`, passed at `lib/session.ts:310`. A gtoken
mismatch gets *every* authed call rejected whoever else is signed in, so "rejected soon after a
replacement" does not imply displacement.

**Resolved by the defect 2 fix, without touching the warning.** The hold-off is reached only from
`recoverRejectedSession`, which is reached only when `tokenRejected` says the credential is finished.
A gtoken mismatch no longer says that, so it never gets that far. The wording stays as it is: for the
repeated displacement it was written about, it is accurate.

## Correction (2026-09-12): a second, unrelated failure was hiding behind the first

Everything below still stands, but it was not the whole story and not the first thing to fix. With the
SDK's logger finally connected, the next run failed differently: `26108 Email address or password
incorrect` on credentials that were correct.

That one is **this repo's bug, not the SDK's, and it is not about the country.** The first reading
here blamed the country picker, because the log showed `region: us-pr` and the account looked
European. It was not — the account is a US one, and `us-pr` was right. The picker was fixed anyway
(it preselected nothing, so the browser offered the first name in a sorted list, Afghanistan, to
anyone who pressed Continue without scrolling) but that was robustness, not this failure.

**The cause is that the SDK client captures e-mail, password and country at construction and never
re-reads them, and `login()` built one only when there was none.** Typing a second account into the
pair view stored its credentials, skipped the build, and signed in with whatever the live client
already held — so the cloud's "Email address or password incorrect" was true of the credentials it
was sent and silent about the ones that were typed. Nothing recovered short of an app restart, which
is why it looked like the account itself was broken. The country had the same fault: choosing one
never reached a client that already existed.

`Session.bindTo` now rebuilds the client whenever the credentials it was built against change, closes
the one it replaces, and clears the persisted session — which holds a token for the OLD account, and
which the SDK restores in preference to logging in, so leaving it would answer a sign-in as the wrong
account rather than failing. The digest that detects the change is persisted, because a restart
between changing the credentials and using them would otherwise restore the previous account
silently.

~~**The defects below are not refuted, but they are no longer known to be reachable.**~~ **Withdrawn
2026-09-16** — see the confirmation above. This paragraph doubted whether the gtoken 401 was what a
correctly-routed login hits, because the log it was diagnosed from might have been on the wrong
country. A second log, on the right country with no 2FA in the run, hits it anyway. The doubt was
worth recording and is now answered.

## What happens

A sign-in succeeds, and three seconds later the first authenticated call fails. The SDK reads that
failure as an expired token, clears the session and re-logs in — which asks the cloud for a new
verification code, while the person is still typing the previous one. Redacted from a Homey Pro:

```
[session] → pending
[session] → require_2fa
[session] → ok                                    ← signed in
[session] expired, re-authenticating /app/house/get_house_list failed (401/401):
           token = <redacted>, gtoken not equal userid error
[session] → reauth
[session] → pending
[session] → require_2fa                           ← a second code, the first now dead
...
[session] login failed /passport/login failed (200/26050): verify code invalid
[session] → fresh
[session] → pending
[session] → require_2fa
```

Two accounts, the same shape. The account is never reachable, because the loop restarts before any
device list is fetched.

## Defect 1 — `gtoken` is hashed from the wrong id

`gtoken` is an authentication header, `md5(user_id)`, sent beside `x-auth-token` on every authed call
(`authTokenHeaders`, `src/transport/http/mega-client.ts`). The gateway recomputes it from the user the
token belongs to and rejects a mismatch — which is exactly the message it sent: **`gtoken not equal
userid error`**.

The id it is hashed from comes from the login response:

```ts
const userId = (res.ap_cloud_user_id ?? res.user_id ?? res.userId) as string | undefined;
```

`ap_cloud_user_id` wins when present. It is a different identifier from `user_id` — the Anker Passport
cloud's, not the eufy account's — and `/app/*` authenticates against `user_id`. Hashing the wrong one
produces a header the gateway cannot match, on a token that is otherwise perfectly good.

`ap_cloud_user_id` appears in the SDK exactly once, at that line, with nothing recording why it is
preferred. (`getCiphers` also takes a `userId`, but it is a parameter — the station's
`member.admin_user_id` — and unrelated to `auth_.userId`.)

**The fix, as shipped, is narrower than "flip the `??` chain" — deliberately.** Reading the SDK with
the source in hand turned up what this section missed: `auth_.userId` is not only `gtoken`'s input. It
also feeds the Tuya binding (`eufy-mega.ts`), the P2P acting-user fallback (`command-router.ts`) and
stored-image partitioning, and it is persisted. Changing which id it holds changes all of those at
once, on a hypothesis nobody has confirmed.

So the account's own `user_id` is carried alongside as `accountUserId`, and only the one header the
gateway checks is pinned to the one id it checks against (`gtokenHeader()`). On an account whose two
ids agree the header is byte-identical to before — which is what makes it safe to ship without the
capture. The original advice to **confirm first** was right about the flip and too strict for this.

Structurally there is not much room for another answer. `auth_.userId` is set in exactly one place
from the login response, and `gtoken` is `md5` of it; for the gateway to say the two disagree,
`auth_.userId` has to be something other than the user the token is bound to, and the `??` chain is
the only thing that can make it so. But "not much room" is not a capture, so confirm it.

### Getting the confirmation — and why the first attempt at this was wrong

This originally said the evidence was one debug run away, because the SDK logs `[mega] login resp
keys:` on every login. **That was wrong, and the reason is a defect of its own, in this repo.** The
app passed no `logger` to the SDK at all, so the SDK used its `noopLogger` and swallowed everything —
that line could never have appeared in a Homey log, no matter what anyone set. The roadmap had
claimed for months that the logger was already wired.

It is wired now (`sdkLogger` in `app.ts`): `warn` and `error` unconditionally, `debug` while no
session is established. A login runs entirely inside that window, so the next failed sign-in prints
the response keys, and with them whether `ap_cloud_user_id` is present and whether it differs from
`user_id`. If they are always equal, defect 1 is not the cause and the 401 needs another
explanation.

## Defect 2 — that 401 is then classified as an expired token

`tokenRejected(code, msg)` decides whether a 401 means "this credential is finished" or "this request
was refused for some other reason". Its own JSDoc names the cost of getting it wrong: *"clearing a
healthy session on one of those costs a re-2FA."* That is what happened, repeatedly.

The predicate matches `token.*(expired|error|not exist)`. The message begins `token = <redacted>, `
and ends `error`, so `token` matches at position 0 and `error` at the end:

```
$ node -e '...tokenRejected from mega-client.ts...'
true   the observed failure    token = …, gtoken not equal userid error
true   a real expiry           token not exist, token = …
true   a real kick             token does not exist because it was kicked out
```

The wildcard reaches across the echoed token and picks up an `error` that belongs to a different
noun. A `gtoken` mismatch is a **header** fault, not a credential one: the token is valid, and
re-logging in cannot fix it — it just spends another verification code.

This defect is independent of defect 1 and worth fixing on its own. Any future 401 whose message
happens to contain the word `error` after the word `token` will clear a healthy session, and the
symptom — an endless 2FA loop — gives no hint of the cause.

**The fix as first written here was wrong in both halves, and the code says why.** It proposed two
alternatives, either of which "would do it". Neither does, and `withoutTokenEcho` is applied *before*
the match, not later:

- *Strip the echo first.* It already is — but `withoutTokenEcho` **redacts in place**, leaving
  `token = <redacted>`. The placeholder still carries the word `token`, so it still supplies the
  anchor. Dropping the clause outright does work, and that is what shipped (`withoutTokenClause`,
  classification only; the redaction a person reads is unchanged).
- *Anchor the wildcard.* On its own it fails for a second reason this section never noticed:
  **`gtoken` contains `token`**. With the echo gone the match simply re-anchors inside the other
  header's name. `token` has to be matched as a whole word too.

Both, or it still matches. The regression test is in `session-expiry.spec.ts` and was checked against
the old classifier: it fails there with the real symptom — `SessionExpiredError`, session cleared.

## What is NOT a defect

**An account with 2FA disabled is still asked for a code.** The SDK does not invent the challenge —
it raises one only when the server sends `fa_info.info` — so the cloud asked for it. The likely reason
is eufy's unrecognised-device verification rather than account 2FA: the token binds to a device
identity, not to the account alone, and this app deliberately generates its own `openudid` so it does
not displace the phone's session (see [02 · Pairing & drivers](../plan/02-pairing-and-drivers.md)). A
device the cloud has not seen gets a code the first time regardless of the account's 2FA setting.
Stated as probable, not confirmed — the same debug run that settles defect 1 would settle this.

The 2026-09-16 log is weak support for it: that sign-in raised no challenge at all (`fa_info.step: 0`)
on an install whose `openudid` the cloud had evidently already seen, which is what device-bound
verification predicts and what account-level 2FA would not. Weak because the log cannot show whether
that account has 2FA switched on, so a 2FA-disabled account and an already-trusted device look
identical from here.

**`verify code invalid` is a symptom, not a third defect.** Each login attempt issues a fresh code and
invalidates the last. The loop above fires a new login every few seconds, so a code typed by hand is
usually dead before it is submitted.

## Why the app does not work around it

The app's `sessionExpired` handler logs, sets `reauth` and retries on a backoff. That is the right
response to a session that really has expired, and there is nothing in the event to tell it this one
had not. Adding a filter here — "re-auth unless the message mentions gtoken" — would put a wire fact
in the presentation layer, which is the one thing `AGENTS.md` is most explicit about. The SDK owns
what counts as an expired session, and it is where both fixes belong.
