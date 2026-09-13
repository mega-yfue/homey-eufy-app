# What the Clean app can do with a robot that this one cannot

**Where the work lands:** [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk), in one place, for all
three of them. Nothing in this repo changes until the SDK publishes a verb — and the app-side half of
the same comparison is already done and shipped, which is what makes the remainder legible.

**Status: two of the three verbs now exist, and the app uses one of them.** The comparison was run
against `martijnpoppen/com.eufylife.home` after a report that this app was "missing flow cards" for
vacuums. Two of the three gaps it found were this app's and are fixed; the third was not a gap in one
feature but the same missing shape three times over, and
[eufy-sdk#164](https://github.com/mega-yfue/eufy-sdk/pull/164) closed two of those three.

**What the app ships off the back of it:** a *Run a cleaning scene* action whose argument is an
autocomplete of the robot's OWN scene names, read off its last scene report. So where the Clean app
fires ids 1–10 at a robot that may hold none of them, this one offers the names their owner typed and
nothing else — a robot with no scenes offers an empty picker rather than a card that fails when it
runs. Room and zone cleans are callable in the SDK but not offered here yet: see *What is left* below.

## What the Clean app actually offers

Four action cards, no triggers and no conditions of its own — everything else in its Flow surface
comes from the standard Homey capabilities its drivers declare statically.

| Card | Arguments | Here |
| --- | --- | --- |
| `action_measure_clean_speed` | quiet / standard / turbo / max | `eufy_vacuum_suction_suction_set_value` |
| `action_control_mode` | auto-clean / go-home / stop / pause / play | Homey's own `vacuumcleaner_state` cards, routed by `VACUUM_STATE_COMMANDS`, plus `eufy_vacuum_resume_cleaning` |
| `action_clean_params` | clean type, mop mode, clean extent | **no SDK write** |
| `action_scenes` | scene 1 … scene 10 | **no SDK verb** |

## The three verbs

Written when each was a frame the SDK could BUILD and a consumer could not reach: `@internal`, absent
from the barrel, no capability member exposing one, so `dev.vacuumClean()` had no way to send any of
them. Two have since been published as members (`startScene`, `cleanRooms`/`cleanZones`); the
paragraphs below are kept because the reasoning about where each argument comes from is what made that
possible, and because the third is unchanged.

- **`encodeSceneClean(sceneId)`** — runs a saved scene. The read half is already published and is
  better than the Clean app's: `scenes()` decodes the real `SceneResponse` off DP 180, so this app
  would offer a picker of the robot's own scene NAMES where the Clean app fires ids 1–10 blind at a
  robot that may hold none of them. The machinery for that picker exists — it is what the light-effect
  card does with `smart_light.setEffect` and a runtime catalog.
- **`encodeSelectRoomsClean(mapId, rooms, cleanTimes)`** — cleans named rooms of a named map. This is
  the roadmap's own Phase 4 line, "room selection as an autocomplete Flow argument", and the thing
  that used to block it no longer does: `SceneInfo.mapid` puts a real map id on DP 180, which
  `vacuum-scenes.ts` says outright is one of only two the device reports.
- **Clean parameters** — `cleanType`, `cleanExtent`, `mopLevel`, `mopWater` and `cleaningStrength` are
  all declared read-only. `mopLevel` is marked `verified`, but that is provenance for the READ,
  captured on a live T2351; none of them carries a `write` builder. This is the one of the three with
  no frame waiting behind it.

The pattern is worth naming because it will recur: a wire the SDK has decoded well enough to READ is
not automatically one a consumer can WRITE, and the absence looks identical from here to a feature the
hardware does not have.

## What was this app's, and is fixed

Nothing the SDK offers was being dropped — every writable property and every method on the vacuum tile
already had a card or was covered by Homey's own `vacuumcleaner_state`. But three shapes of reading
were rendering on the tile with no Flow card at all, and each was a separate omission in the card
generator:

1. **Numbers had no condition.** Cards were emitted only for a value with a named domain, and a
   read-only number was dropped outright — the error code, the cleaned area, the lifetime counters. A
   number is now asked about as a THRESHOLD, since equality against a raw reading almost never matches.
2. **Borrowed reads were invisible.** A member decoding a field out of another member's payload
   declares no `param` and so publishes no spec in the flat schema, though `describe()` publishes it
   as an ordinary read. `tools/gen-capabilities.ts` has a second pass over `borrowedProperties` for
   exactly this; the flow generator had none. That is where the filter, mop, rolling-brush, scraper,
   sensor, dust-bag and dirty-water hours went, and the mop level with them.
3. **Read-only booleans had nothing.** Toggle cards were built from writable booleans only, so
   `childLock`, `petMode`, `hasValidMap`, `poopAvoidance`, `waterLevelSwitch` and the do-not-disturb
   flags were tile rows and no more.

Vacuum went from 9 triggers / 10 conditions to 15 / 63; mower from 7 / 10 to 13 / 60; every tile
gained some. All three were found by a user noticing, none by the build, so the guard matters more
than the fixes: `every capability a tile installs can be asked about in a Flow` in `test/flow.test.ts`
walks the same two passes both generators walk and fails on anything with no card. A bare string with
no domain is the one exemption and the spec pins the six ids rather than describing the rule.

## What is left

1. ~~`startScene(id)` — a Flow action with an autocomplete of real scene names, built like the light
   effect picker.~~ **Done.** `vacuum_clean.startScene` in `ACTION_TITLES`, filled from `scenes()`
   through `lib/scenes.ts`. Withdrawn from the mower tile, which shares the clean-line module but has
   no floor map and so never reports a scene — the card would have opened on an empty picker.
2. `cleanRooms(mapId, rooms)` — **callable in the SDK, not offered here.** The verb exists and the map
   id is on DP 180, but a Flow card needs TWO autocompletes (a map, then rooms within it) and the SDK
   publishes no room list: a scene names the map its rooms belong to and not the rooms themselves. So
   the argument a person would pick from does not exist yet, which is a different gap from the one this
   document opened with. The same holds for `cleanZones`, whose argument is a rectangle no picker can
   offer at all.
3. Clean-parameter writes — unchanged, and still the one that needs the wire captured first.

All three verbs have been run against a live robot, so what holds the other two back is not evidence —
it is that a Flow card needs something for a person to PICK, and only the scene list exists. That is the
distinction this document was written to name, arriving from the other side: the SDK can send a room
clean perfectly well, and the app still has nothing to offer in the argument.
