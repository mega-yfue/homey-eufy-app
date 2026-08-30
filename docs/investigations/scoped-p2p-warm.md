# Don't dial stations nobody asked for, and don't re-dial ones that never answer

**Where the work lands:** [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk). Unlike the other two
briefs here, neither of these is an open question — the behaviour is understood and both fixes are
small. What they need is a decision, not a capture.

**Reported from a real account:** standalone cameras that are on the eufy account, not added to Homey,
and currently switched off. The app dials them at every login, and every attempt runs to its timeout.

Two changes come out of that, independent, either useful alone:

| | Stops | |
| --- | --- | --- |
| **1** | dialling stations the host does not want | a `warmStations` predicate |
| **2** | re-dialling stations that never answer | a per-station backoff window |

---

# Change 1 — warm only the stations the host wants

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

## The option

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

---

# Change 2 — back off a station that will not answer

Independent of the predicate, and for the reported case possibly the more valuable of the two: the
predicate stops dialling devices the host does not want, while this stops re-dialling devices that are
not there.

Neither replaces the other. A switched-off device the host DOES want is still worth one attempt — it
may be back. An unpaired device that IS powered warms successfully today, so no backoff ever triggers
on it, and only the predicate keeps it out.

## Why every login is the wrong cadence

A warm failure is not a transient fault. A station that did not answer is switched off, unplugged or
off the network, and it stays that way until a person changes something — minutes to months. Retrying
on a schedule the SDK picked (every login, every re-login) spends a full connect timeout on each,
learns nothing new, and delays the stations that would have answered, since the warm set starts
together.

## The shape

Per station, in the same place the warm set is built:

```
attempt 1 fails  → do not retry for  1 min
attempt 2 fails  → 5 min
attempt 3 fails  → 15 min
attempt 4+       → 60 min (the cap)
```

Held in memory, not persisted: a process restart is a reasonable moment to believe the world may have
changed, and persisting it would mean a station stayed shunned across an update that was meant to fix
it.

Four properties; the first and the last are what keep it safe:

- **The window is consulted only for the SPECULATIVE warm.** An on-demand open — a command, a stream,
  an event pre-warm — ignores it completely and dials immediately. Backoff must never be the reason a
  user's tap does nothing; the worst it may cost is a pre-warm.
- **Success resets it**, to nothing, not to the previous step.
- **Evidence that the device is back resets it too, immediately.** The SDK already has an account-wide
  push socket and MQTT; a signal from a station that is being backed off is proof it is reachable, and
  the next warm should not wait out a 60-minute window it has just disproved. This is the detail that
  turns "backed off" from a penalty into an inference.
- **A warm the predicate declined is not a failure.** It never entered the set, so it has no attempt
  count and no window — otherwise unpairing a device would leave it shunned for an hour after it was
  paired again.

## What it should report

`p2pConnect` / `p2pClose` already track sessions coming and going. A station being SKIPPED is neither,
and it is exactly what a host needs to explain a device that feels slow to wake — so it is worth an
event, or at minimum a logged reason carrying the station and the remaining window. Without one, the
difference between "backed off" and "the SDK forgot about it" is invisible from outside.

---

## Rules that apply to whatever you write down

From `eufy-sdk/AGENTS.md`, and they are not optional:

- **No real device data anywhere** — not in code, tests, docs, or commit messages. Serials (`T####…`),
  the P2P device id (treat it as a credential), account and user ids, device names, LAN/WAN IPs, key
  material, capture files. Redact to synthetic placeholders. Grep the diff before committing.
- **The SDK is consumer-agnostic** — no naming Homey or its stack in that repository;
  `guard:consumer-agnostic` enforces it in CI. That is why this brief lives here and the option lands
  there, and why the option is phrased as "what the host knows", not "what is paired".
