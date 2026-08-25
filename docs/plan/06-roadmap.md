# 6 · Roadmap

Phases are gated on exit criteria, not dates. Each phase leaves the app installable and useful.

## Phase 0 — Unblock

Nothing here is in this repository; all of it is in `eufy-sdk`.

| | Item | Exit criterion |
| --- | --- | --- |
| **B1** | Node 22 support | `eufy-sdk` installs and its test suite passes on Node 22. Needs an audit of Node 24-only API usage once the source lands, not just an `engines` edit. |
| **B2** | Snapshot without `ffmpeg` | Either a dependency-free keyframe → JPEG path in the SDK, or a decision to bundle a static binary (see [04](./04-media.md)). A decision, not necessarily the code. |
| | SDK `0.1.0` published | The app cannot depend on `0.0.1` — it is an empty placeholder package. |

> File B1 and B2 in `eufy-sdk` **consumer-agnostically**. That repository's `AGENTS.md` forbids naming
> a specific host or its stack, and `guard:consumer-agnostic` fails CI on it. "A host on Node 22",
> "a caller with no `ffmpeg` available".

## Phase 1 — Skeleton and the first camera

- App scaffold under Homey Compose: `.homeycompose/app.json`, `app.js`, locales, store assets.
- `lib/session.js`: login, captcha, 2FA, reauth, persistence.
- Custom pair views: `login_eufy`, `captcha`, `2fa`.
- `lib/registry.js` and event fan-out.
- `lib/capability-map.js` and the build-time custom-capability generator in `tools/`.
- Driver `camera`, read paths only — no media, no writes.

**Exit:** a camera pairs against a real account, reports battery, motion and its other read-only
properties, survives an app restart, and recovers from a session kicked by the phone app.

## Phase 2 — Security breadth

- Drivers `doorbell`, `station`, `sensor`, `lock`.
- Guard mode onto `homealarm_state`.
- Writable capabilities, gated on the SDK's verified-write flags.
- The full trigger set plus the generic any-detection trigger.

**Exit:** every device the old security app supports pairs and reports correctly, with the exception
of media. Verified against the old app's 37-model driver list as a coverage checklist — that list is
the closest thing to a device inventory that exists.

## Phase 3 — Media

- `lib/media-server.js`: one HTTP listener, HLS per camera, idle teardown.
- `setCameraVideo` via `createVideoHLS()`; native RTSP as a per-device setting.
- Event image and on-demand snapshot images.
- Concurrency cap and battery-camera stream budget.

**Exit:** live video on a battery camera — the thing the old app cannot do at all — plus a snapshot
Flow action returning an image token, and no runaway P2P session after a viewer closes the tab.

## Phase 4 — The rest of the ecosystem

- Drivers `vacuum`, `mower`, `light`.
- `vacuumcleaner_state`, consumables, fan speed; room selection as an autocomplete Flow argument.
- Verify the mower device class question from [02](./02-pairing-and-drivers.md).

**Exit:** the Clean app's vacuum coverage is matched, and mowers and lights pair with capabilities
derived from their reported properties.

## Phase 5 — Finish

- Widgets: camera (snapshot + live), guard mode.
- App settings: poll interval, stream concurrency, logging.
- Locales carried over from both old apps.
- Store assets at every required size; `README.txt` including the independence disclaimer.
- `homey app validate --level=publish` clean.

## Phase 6 — Publish and deprecate

Per [05 · Migration](./05-migration.md): publish, then deprecate old drivers category by category as
each is covered, keeping both old apps published for at least one release cycle after full coverage.

---

## Dependency graph

```
B1 (Node 22) ──┬─► Phase 1 ──► Phase 2 ──┬─► Phase 4 ──► Phase 5 ──► Phase 6
               │                          │
B2 (snapshot) ─┴──────────────────────────┴─► Phase 3 ─────────────────┘
```

Phase 3 needs both blockers; Phases 1, 2 and 4 need only B1. If B2 drags, media slips without
stalling the app.

## Risks

| Risk | Mitigation |
| --- | --- |
| **B1 turns out to be deep** — the SDK uses Node 24 APIs with no Node 22 equivalent | Audit early, in Phase 0. This is the only risk that can end the project, so it is the first thing to find out. |
| **One session per account** — Homey and the phone app fight | Documented on the login view; silent reauth; recommend a dedicated account. Already the old app's top support issue, so it is a known quantity. |
| **Homey Pro memory** under concurrent streams | Hard concurrency cap, idle teardown, one shared HTTP server, stream budget honoured. |
| **Custom capability codegen drifts** from the SDK's property catalogue | The generator runs in CI and fails on drift, the way the SDK's own guard scripts do. |
| **App Store review** on a first submission | First-time submissions must be complete — all icons, images and texts. Budget Phase 5 properly rather than treating assets as a footnote. |
| **Mower class** does not exist | `other` is a working fallback; costs UI affordances only. |
| **Real device data leaking** into the repo | The SDK's rule applies here too: no serials, P2P device ids, account ids, device names, IPs or capture files. Synthetic placeholders in every fixture, doc and commit message. |
