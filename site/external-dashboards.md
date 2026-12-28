# Live video on your own dashboard

You can show a eufy camera's live video on a dashboard outside Homey, such as a wall tablet or a page
you made yourself. Homey hands the stream to any dashboard that has an API key, so there is nothing to
switch on in this app.

## What you need

- A **Homey Pro (2023 or newer)**, a **Homey Pro mini** or a **Homey Self-Hosted Server**, on version
  **12.12.0** or newer. [Homey Cloud has no live video](/pro-vs-cloud).
- Live video that already plays on the camera's tile in Homey. If it doesn't,
  [fix that first](/troubleshooting#live-video-doesn-t-start).
- An **API key**: in the [Homey Web App](https://my.homey.app), go to _Settings → API Keys_ and make
  one that may only **view devices**.

::: warning Anyone with the key can watch your cameras
Everyone who can open a page can read the key inside it. Keep the page on your home network. If other
people can reach your dashboard, let its server call Homey, so the key never reaches the browser.
:::

## If your dashboard already supports Homey cameras

Give it the API key and pick the camera. It has to play Homey's own **WebRTC** video. A dashboard that
only shows Homey's camera pictures will show the Event image and the Snapshot, not live video.

## If you build your own

Homey uses standard WebRTC. These are the calls, each with the header `Authorization: Bearer <key>`:

| Step | Call |
| --- | --- |
| 1. Find the video | `GET /api/manager/devices/device/<device id>`, then read `videos[0].videoObj.id` |
| 2. Start it | `POST /api/manager/videos/video/<video id>/offer` with `{ "offer": "<SDP>" }`. The answer is `{ "answerSdp", "streamId" }` |
| 3. Keep it running | `POST /api/manager/videos/video/<video id>/keep-alive` with `{ "streamId" }`, every 5 seconds |

Homey doesn't document the video calls for outside use, so a Homey update could change them.

This page does all three. Save it as `camera.html`, fill in the two values at the top of the script and
open it from your dashboard's web server:

<<< ./examples/camera.html

## Good to know

- **Playing wakes the camera.** Start the video when someone taps it, and stop it when they leave. A
  battery camera that plays all day on a wall tablet will run flat.
- **A HomeBase serves one camera at a time**, so a dashboard with four live cameras on one HomeBase
  won't work. Show pictures, and play the one that's tapped.
- **The first picture takes a few seconds**, because the camera has to wake up.
- **There is no sound.**
- **No picture, but the tile in the Homey app works?** The camera may send H.265, which not every
  browser can play. Try another browser, or pick a lower quality for the camera in the eufy app.
- **A page on `https://` can't call Homey on `http://`.** The browser blocks it. Use `http://` for both,
  or let your dashboard's server make the calls.
