# Does the Event image path hold memory per detection?

> Status: **open — harness written, not yet run on hardware.**

## Why this is asked

A user's Homey Pro 2026 on v0.22.0 was stopped on "Memory Warning Limit Reached" twice in one morning.
Both stops came after a burst of doorbell detections, and nothing else in the log lined up with them.
The overnight run that came before survived ten hours, including the vacuum's map traffic. Within the
run that followed, the off-heap reading climbed with the detections:

```
07:02:34  memory high-water 36 MB — heap 32 MB, video 4 MB
07:11:46  event image refreshed on detection
07:12:04  memory high-water 44 MB — heap 33 MB, video 11 MB
07:17:27  event image refreshed on detection
07:17:34  memory high-water 55 MB — heap 38 MB, video 17 MB
          … six more refreshes, then the stop
```

The log has no RSS. None of the three readers in `lib/memory.ts` answered on that host, so the
figure the watchdog acted on is not in it. What it does show is off-heap memory growing alongside
detections, against a ~31 MB margin over idle (`AGENTS.md`).

The SDK holds **one** retained thumbnail per device, and at most 64 remembered URLs
(`transport/stored-image-cache.ts`), so the store itself does not grow. That leaves the app side as the
suspect: `EventImageWatch` hashing the picture every 500 ms until it changes, `LastGoodImage` caching
it, and Homey re-reading the image through `setStream` on every `image.update()`.

## The harness

`lib/event-image-repro.ts` drives that path, and only that path, on a real Homey. Each round runs a
detection's sequence: the watch samples the old picture, a refresh starts and finds nothing new, and
1.5 s later a new picture lands (a fresh Buffer the size of the real thumbnail, made distinct by a
JPEG comment segment). The settle then refreshes the Homey image. No Flow trigger fires, no camera is
woken, and nothing goes to the network.

It only runs when an `env.json` in the app root names the device. That file is git-ignored. **Delete it
before `homey app publish`**, because a published build ships whatever `env.json` is in the folder.

```json
{
  "EUFY_REPRO_EVENT_IMAGE": "Doorbell",
  "EUFY_REPRO_ROUNDS": "20",
  "EUFY_REPRO_INTERVAL_S": "30",
  "EUFY_REPRO_SETTLE_S": "300",
  "EUFY_REPRO_UPDATE": "true"
}
```

Keys and defaults are in the module's JSDoc. `EUFY_REPRO_UPDATE=false` is the control. It runs the
same rounds and hashes, but never tells Homey to re-read the image.

### Running it

1. Pick a camera that has an Event image. Using one with a recent detection means the base picture is
   a real thumbnail at real size.
2. Write `env.json` as above, then `npm run dev` (or `npm run run:homey`).
3. In a second terminal, start the poller at the same time: `npm run watch:usage -- 10 update.jsonl`.
   It writes the watchdog's own figure, `get-app-usage`, to a file every 10 s.
4. Leave the run alone until the app logs `[repro] done`. With the defaults that is about 20 minutes
   (5 baseline + ~10 rounds + 5 tail). Note whether a dashboard or the device page showing the Event
   image is open. That decides whether Homey actually pulls each refresh, so run both ways.
5. Repeat with `"EUFY_REPRO_UPDATE": "false"` into `control.jsonl`, from a fresh app start each time.
   The arena floor is set early and never returns (`malloc-arenas.md`), so a second run in the same
   process measures nothing new.

### Reading it

Lay the `[repro]` lines (each carries heap and video) against the `rss` in the `.jsonl`:

- **RSS steps per round in the update run and stays flat in the control:** Homey's image re-read is
  the cost. It lands here: refresh less, for example once per picture per process rather than per
  viewer, or not at all when nothing is showing it.
- **Both runs climb:** the watch or the cache is the cost. It lands here too, in `lib/event-image.ts`
  or `lib/last-good-image.ts`.
- **Both stay flat, and RSS falls back by the tail:** the path is not the cause. The next suspect is
  the SDK's thumbnail download itself (fetch plus decrypt per detection), which this harness skips
  on purpose. Measuring that needs real detections.

## Verdict

Pending a run.
