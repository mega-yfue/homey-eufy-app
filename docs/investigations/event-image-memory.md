# Does the Event image path hold memory per detection?

> Status: **answered 2026-12-14 — not a leak per detection. One large picture is the cost. SDK #772
> refused the ones over its ceiling; a picture just under it still ended the app on v0.29.3
> (2026-12-19). The fix for that is on the SDK branch `martijnpoppen/awesome-mayer-l95o4u`, not yet
> merged into `homey-app` and not yet run on a device.**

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

Answered on 2026-12-14 from real detections on a Homey Pro 2023 (Node 22), not from the harness.

- **Not a leak per detection.** A normal event picture is 200×152 to 376×280 and 5 to 25 KB. Each one
  costs 1 to 3 MB at its peak and gives it back.
- **One oversized picture ends the app.** The SDK's decoder refuses it, but only after it took the
  memory: one step of about +17 MB heap and +24 MB buffers, so about 45 MB in total. The app was
  stopped at 184 MB and at 187 MB. In the log it reads
  `[stored-snapshot-cache] candidate failed { class: 'invalid-image' }` right before
  `memory high-water`. Both times it was the second event shortly after a first one.
- **The fix is in the SDK**: [eufy-sdk #772](https://github.com/mega-yfue/eufy-sdk/pull/772) refuses
  the picture before decoding it. Not yet run on a device.
- **Still open:** the real size of the refused picture. And a picture just under the SDK's 24 MB
  decode ceiling still decodes: 1280×720 kept about 39 MB in a local run, which would also end the app.

The `event image refreshed on detection (N bytes, W×H)` log line stays, so the next oversized picture
shows its size.

## 2026-12-19: a picture under the ceiling ends the app too

A Homey Pro on v0.29.3 was stopped on "Memory Warning Limit Reached" when a doorbell and two cameras
saw the same person within twenty seconds. It was the seventh stop in three days on that Homey.

```
10:36:57  memory 151 MB — heap 34 MB, video 4 MB, peak rss 151 MB
10:43:25  [Doorbell] event image refreshed on detection (124601 bytes, 1176×880) — video 15 MB, peak rss 172 MB
10:43:38  [Camera 1] event image refreshed on detection (68014 bytes, 760×568) — video 13 MB
10:43:43  [Camera 2] event image refreshed on detection (10898 bytes, 280×208) — video 15 MB
10:44:55  Anker Eufy app initialised
```

- **The cost is the SDK's one `jpeg-js` decode per v2 thumbnail**, the "probe" that measures the
  contrast correction. It is the only image decoder in the process. Measured off-device in a fresh
  process: +43.5 MB peak RSS for a 1176×880 picture, +16 MB for 760×568, +2 MB for 376×280.
- **#772's ceiling does not refuse these.** It counts 22.8 MB for 1176×880 at 4:4:4, under its 24 MB.
- **The fix takes the decode out.** The SDK reads the same pixels from the scan one MCU at a time
  into three histograms. Off-device the 1176×880 case then moves peak RSS by nothing measurable, and
  the reconstructed picture is the same to within two points of JPEG quality on 132 synthetic
  thumbnails. `jpeg-js` leaves the SDK's runtime dependencies, so the app no longer ships it.
- **Not shown by the log:** that these pictures arrived as v2. The SDK does not log the wrapper of a
  picture it retains. No other path in the process allocates megabytes for a 124 kB picture.
- **Still open:** this Homey idles at a peak RSS of 151 MB after three days, against about 136 MB after
  start, so the margin a picture has to fit in is small before any picture arrives.

