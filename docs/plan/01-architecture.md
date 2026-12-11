# 1 · Architecture

## Where the SDK runs

Inside the app. Homey Pro runs apps as Node processes on the hub itself, so `eufy-sdk` is an ordinary
`dependencies` entry and the app holds the client directly.

```
Homey Pro (Node 22)
└── com.eufy  (this app)
    ├── app.ts ──────────── owns the ONE EufyClient instance + login state machine
    ├── lib/
    │   ├── session.ts ──── credentials, 2FA/captcha, reauth, persistence
    │   ├── registry.ts ─── sn → Homey Device index, event fan-out
    │   ├── capability-map.ts  SDK property/capability → Homey capability (single source of truth)
    │   ├── rtsp-video.ts      live video: publish eufy's own RTSP on demand, idle teardown
    │   ├── rtsp.ts            find and prove the device-reported RTSP URL before use
    │   ├── live-egress.ts     live video where the station refuses RTSP: SDK frames over loopback
    │   ├── annexb.ts          read Annex-B access units: NAL split, keyframe test, log description
    │   ├── snapshot.ts ─── one keyframe → one JPEG, via a child
    │   ├── ffmpeg.ts ───── resolve/fetch the musl static binary, run it, read the JPEG back
    │   └── flow.ts ─────── Flow card registration, driven by the same tables
    └── drivers/
        ├── camera/ doorbell/ station/ lock/
        └── sensor/ vacuum/ mower/ light/
```

Rejected alternative: talking to `ha-eufy-sdk-bridge` over its WebSocket. That bridge exists because
Home Assistant integrations are Python and cannot host a Node SDK; Homey has no such gap. Requiring a
Docker host beside Homey would fail App Store review and would be a worse experience even if it
didn't.

## One client, many devices

`app.js` owns exactly one `EufyClient`. Drivers and devices never construct their own.

- **Login is app-level.** A driver's pair session drives the app's login state machine; it does not
  hold credentials of its own. The eufy cloud permits **one active session per account**, so a
  second login anywhere — including the phone app — invalidates this one. The SDK surfaces that as a
  re-auth state; the app must recover silently and only bother the user when a fresh 2FA code is
  actually needed.
- **Devices are leaves.** A Homey `Device` holds a serial and asks the registry for its SDK `Device`.
  It never caches the SDK object across a reconnect.
- **Events fan out through the registry.** The SDK emits semantic events carrying `deviceSn`; the
  registry maps that to the Homey device and calls into it. No driver subscribes to the client
  directly — that is how you end up with duplicate listeners after a re-login.

## The three data shapes the app consumes

Everything the app renders comes from three SDK surfaces. Nothing else should be reached for.

| Surface | Shape | Used for |
| --- | --- | --- |
| `device.describe()` | `{ sn, name, model, modelName, codec, capabilities[] }` | Which driver a device belongs to; the pairing list entry |
| `device.properties` | `[{ name, type, unit, kind, writable, enumValues, description }]` | Which Homey capabilities to install — the **manifest**, static per device |
| `device.getProperties()` | `{ name: { value } }` | Current values at init and after a poll |

`ha-eufy-sdk-bridge`'s `src/device-view.mjs` already projects exactly these three into a host-facing
view, and its entity rule — *writable bool → switch, enum → select, number → number, else sensor* —
is the same rule this app applies to Homey capabilities. Where the two hosts agree, keep them
agreeing; a divergence should be a deliberate note, not an accident.

## Session lifecycle

```
        ┌─────────┐  credentials   ┌──────────┐
        │  fresh  │ ─────────────► │ pending  │
        └─────────┘                └────┬─────┘
                          ┌─────────────┼─────────────┐
                          ▼             ▼             ▼
                   require_captcha  require_2fa      ok
                          │             │             │
                          └──── answer ─┴──── code ───┤
                                                      ▼
                                          ┌───────────────────────┐
                            session kicked│        reauth         │ automatic
                            elsewhere ───►│  (silent retry loop)  │──────────► ok
                                          └───────────────────────┘
```

- **Persist the session, not the password**, wherever the SDK's session store allows it. Credentials
  that must be kept go in the app's settings STORE (`homey.settings`, not a settings page — there is
  none), never in `env.json` (that file is for the developer's secrets,
  is baked into the published bundle, and is not user data).
- **`reauth` is not an error.** Devices stay available; the app retries. Only escalate to
  `setUnavailable()` once retries have genuinely failed, with a message that says *why*.
- **Rate limits are real.** Rapid or failed logins trigger captcha and cooldowns. Back off
  exponentially, and never retry a login in a tight loop on app start.

## Polling and freshness

The SDK pushes semantic events over P2P, MQTT and push, and separately exposes a cloud poll for
property values. Events are the primary path; the poll is a floor, not the mechanism.

- Default poll: **10 minutes** (the SDK default). Expose it as an app setting, as the bridge does with
  `pollMs`. The cloud itself only refreshes these values on the order of minutes — polling faster
  mostly adds load without adding freshness.
- Never poll per device. One client-level poll, fanned out.
- Homey timers must be `this.homey.setInterval` / `setTimeout` so they are cleared on app destroy.

## Failure posture

Borrowed from Hue, which is unusually disciplined here:

- A device that stops answering → `setUnavailable(reason)`. Not stale values presented as live ones.
- A property the device never reported → **the capability is not installed at all**, matching the
  SDK's evidence-gated getters. A phantom capability that always reads `null` is worse than none.
- A write the SDK refuses as unverified → the capability is not installed, so the user never sees a
  control that silently does nothing. This is the SDK's "unverified writes throw rather than guess"
  rule surfacing correctly in a UI.
- Every fire-and-forget promise gets `.catch(this.error)`. An unhandled rejection is fatal on Homey
  Cloud and noisy on Pro.
