# `401 token error`: a displaced session, re-established every five seconds

**Where the work lands:** both repos, in different halves. The SDK owns the rate at which a rejected
token may be replaced; this app owns whether it observes that rate. It did not, and the two halves
together turned one displaced session into a login every five seconds for as long as the app was up.

**Status: the loop is fixed and regression-tested in both repos. The cause of the underlying rejection
is NOT settled** — see [What is still open](#what-is-still-open). Nothing here identifies who displaces
the session; it makes the app stop making it worse, and makes the message say something true.

## The report

```
SessionExpiredError: /app/house/get_house_list failed (401/401): token error — another client may be
signed in with the same account and device identity, and each login displaces the other's session;
give each client its own openudid
    at MegaHttpClient.postSigned
    at async DeviceRegistry.getDevices
```

Two facts are in that one line, and both matter.

**It is the hold-off talking.** The SDK appends that hint in exactly one case: a token was replaced
recently, and another rejection arrived before the hold-off on replacing it again had elapsed
(`recoverRejectedSession` → `"held-off"`). So this is not a first expiry. It is the second or later
rejection in a run of them, close enough together that the SDK refused to spend another login.

**The remedy it names is one this app already applies.** Homey has generated and persisted its own
`openudid` since `lib/identity.ts`, passed at the client build in `lib/session.ts`. The same wrong turn
was recorded in [`login-gtoken-401.md`](./login-gtoken-401.md) and it was right there too: for a host
that already carries its own device id, that sentence is advice it cannot act on, and it hides the
part that is actionable — *something else is signing in on this account*.

## The loop, which is this repo's bug

The SDK bounds its own replacements: the first is immediate, a second soon after waits a minute,
doubling to a cap of half an hour, because repeated logins on one account are what makes the cloud
start demanding captchas. That bound covered only the logins the SDK spent on itself.

This app held the other half. `Session` answered `sessionExpired` by re-driving `login()` on
`BACKOFF_MS[this.failures]` — and `failures` counts FAILED logins and is reset to zero by every
successful one. A displaced session produces a *successful* login every time, so the index stayed at 0
and the wait stayed at its first rung:

```
[session] expired, re-authenticating …   ← 401
[session] → reauth
[session] → ok                            ← 5s later: a new token, from outside the SDK's hold-off
[session] expired, re-authenticating …   ← the other client displaces it again
```

Every one of those logins is a session the cloud issues and the other client then kicks, and the SDK's
hold-off could not stop it: the hold-off gates `recoverRejectedSession`, and this app was not going
through it. The warning the SDK logged (`holding off 60s`) named a wait nothing was observing.

It also multiplied. `getDevices()` fires one `get_house_list` plus one `get_devs_list` per house, so a
single dead token is rejected several times over, and each rejection the SDK reported got a timer of
its own.

## What changed

**In the SDK** (`fix(http): put the replacement rate on the rejection…`) — the rate stops being
private to the transport:

- `SessionExpiredError` carries `retryAfterMs` (the remainder of the hold-off, from the same arithmetic
  `recoveryDue()` gates on) and `contended` (true when the rejection landed inside that wait).
- A `login()` that follows a rejection counts against the hold-off exactly as the SDK's own recovery
  does, so the wait escalates whoever spends the session — a host loop cannot reset it by being
  outside it.
- The hint leads with the mechanism and offers `openudid` for the case it applies to.

**In this app** — `Session` observes it:

- `reauthDelayMs(expiries, retryAfterMs)` takes the longer of the app's ladder and the SDK's wait. The
  ladder covers the first rejection of a token that had been working, where the SDK reports zero; the
  SDK's number covers displacement, where the ladder alone is far too fast.
- Rejections are counted in their own right rather than riding on `failures`, and a run of them starts
  over once a session has lasted ten minutes — the SDK's own stability window.
- A rejection arriving while a re-authentication is already scheduled is the same rejection reaching
  the app from another call in flight: counted once, one timer.
- The log line says what happened in the displaced case — *another client is signed in on this eufy
  account* — instead of repeating advice about `openudid` at a user who cannot act on it.

This is not the app compensating for an SDK fault, which
[`AGENTS.md`](../../AGENTS.md) forbids: what counts as a dead session, and how fast one may be
replaced, both stay in the SDK. The app reads the rate it publishes.

## What is still open

**Who displaces the session.** The hint's premise — another client on the same account — is the
likeliest reading and is the SDK's own, but nothing in the report proves it, and two candidates behave
identically from here:

1. **A genuine second client.** The phone app, a Home Assistant bridge, or the old Homey app still
   installed (`com.eufylife.security`, which `lib/legacy-apps.ts` already probes for). The SDK's
   `SESSION_KICKED` note records the cloud as keeping *about one session per account* — if that is per
   account rather than per account-and-device, a distinct `openudid` does not isolate anything, and the
   `openudid` premise in [02 · Pairing & drivers](../plan/02-pairing-and-drivers.md) is the finding
   that needs making.
2. **A replacement token that is rejected as soon as it is issued**, for a reason of its own. That is
   what the gtoken mismatch in [`login-gtoken-401.md`](./login-gtoken-401.md) did, and it produced this
   same hold-off warning while having nothing to do with contention. A different header or routing
   fault would look the same again.

**What would settle it.** A diagnostics log covering several minutes of the failure, with the SDK's
`debug` lines. Three things in it tell the two apart: whether `[mega] restored persisted session` or a
full login precedes the first rejection; whether the rejections continue while no other eufy client is
touched; and whether `[mega] ids agree:` is `true` on the logins involved. The app's own line now
carries the wait it is observing, so the log also shows whether the storm is gone.
