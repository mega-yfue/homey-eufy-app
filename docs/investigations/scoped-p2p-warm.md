# Don't dial stations nobody asked for

**Where the work lands:** [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk). Unlike the other two
briefs here, this is not an open question — the behaviour is understood and the fix is a small option.
What it needs is a decision, not a capture.

**Reported from a real account:** standalone cameras that are on the eufy account, not added to Homey,
and currently switched off. The app dials them at every login.

---

## What happens today

`autoRealtime` defaults to `true`, and on a successful login `ensureRealtime` "eagerly warms P2P
**only for wired stations** (HomeBases / mains cameras, which don't drain)". Battery cameras are left
detached and open on demand.

"Wired stations" is derived from the **account roster**. Nothing narrows it to the stations a consumer
actually uses, because the SDK has no idea which those are — and rightly so; it is consumer-agnostic.

A standalone mains camera is its own station (`stationSn === sn`), so it is in that set. Three
consequences, in order of how much they cost:

1. **A device that is switched off is dialled anyway.** The session cannot come up, so the attempt
   runs to its timeout, at every login and every re-login. This is the reported symptom.
2. **A device the consumer never paired is dialled.** The frames it delivers are decoded, fanned out,
   and dropped by a consumer that has no object for that serial.
3. **Each live session is real memory** in the consumer's process — which on a memory-constrained host
   is the difference between working and an app restart.

## What the consumer cannot do about it

- **`autoRealtime: false`** is the only knob, and it is all-or-nothing. `ensureRealtime`, `startPush`
  and `ensureMqttStarted` are all **private**; `waitForRealtime` is the only public member. So turning
  the flag off leaves a host with no supported way to bring up push or MQTT — it loses every event to
  save some P2P sessions.
- **Closing the sessions after the fact** — `getP2pSessions()` is public and returns live `P2PSession`
  objects — fights the SDK's own lifecycle, and the connect attempt to the switched-off device has
  already been paid by then. It also races the re-login path.

So there is no host-side fix. Hence this brief.

## The change

One option, consulted where the warm set is built:

```ts
/**
 * Which stations to warm P2P for at login. Default: every wired station.
 *
 * A host that knows only some of the account's devices are in use — because the user chose them, or
 * because the rest are switched off — narrows the set here. Returning `false` does not DISABLE a
 * station: its P2P still opens on demand for a command, a stream or an event pre-warm, exactly as a
 * battery station's does. This only decides what is dialled speculatively at login.
 */
warmStations?: (stationSn: string) => boolean;
```

A predicate rather than an allowlist, because the host's set changes when a user pairs or removes a
device and a predicate reads the current answer rather than one captured at construction.

Three properties worth keeping:

- **Not a gate.** On-demand open must still work for a station the predicate refused — otherwise a
  host that gets the predicate slightly wrong loses the device entirely, rather than losing a
  pre-warm.
- **Default unchanged.** Absent, every wired station is warmed as now.
- **Consulted per login**, not memoised, so a host that pairs a device gets it warmed on the next
  re-login without reconstructing the client.

## What the consumer then passes

The right set is not "paired devices" — a paired camera behind an unpaired HomeBase still needs that
HomeBase's session, because the station is the P2P endpoint. It is **stations that own at least one
device the host actually has**:

```ts
warmStations: (stationSn) => this.registry.ownsDeviceUnder(stationSn),
```

Which is a roster lookup (`EufyDevice.stationSn`) intersected with the host's own paired set.

## Worth deciding at the same time

Whether a station that failed to warm should be retried on the next login at all, or backed off. A
switched-off device is not a transient failure — it is off until someone turns it on — and dialling it
every login is the same cost repeated. That is a separate change from this one, and possibly a better
one for the reported case, but it does not remove the need for the predicate: an unpaired device that
IS on gets dialled successfully today, and should not be.

## Rules that apply to whatever you write down

From `eufy-sdk/AGENTS.md`, and they are not optional:

- **No real device data anywhere** — not in code, tests, docs, or commit messages. Serials (`T####…`),
  the P2P device id (treat it as a credential), account and user ids, device names, LAN/WAN IPs, key
  material, capture files. Redact to synthetic placeholders. Grep the diff before committing.
- **The SDK is consumer-agnostic** — no naming Homey or its stack in that repository;
  `guard:consumer-agnostic` enforces it in CI. That is why this brief lives here and the option lands
  there, and why the option is phrased as "what the host knows", not "what is paired".
