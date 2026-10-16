# Homey Pro vs Homey Cloud

The app runs on both. The difference comes down to one fact: a **Homey Pro sits in your home**,
next to your eufy devices. **Homey Cloud runs in a datacenter**, and can only reach eufy through
eufy's own cloud.

| | Homey Pro | Homey Cloud |
| --- | :---: | :---: |
| Sign-in, pairing, all device categories | ✅ | ✅ |
| Detections & Flow triggers | ✅ | ✅ |
| Controls, settings, Flow actions | ✅ | ✅ |
| Event image (detection thumbnail) | ✅ | ✅ |
| Dashboard widgets | ✅ | ✅ |
| **Snapshot image** | ✅ | ❌ |
| **Live video** | ✅ ¹ | ❌ |
| Devices under _Discovered devices_ | ✅ | ❌ |
| "Welcome back" when the old app is installed | ✅ | ❌ |

¹ Homey Pro 2023 or newer, or Homey Pro mini.

**Why no snapshots on Cloud?** A snapshot is decoded from video by a small tool (ffmpeg) that the
app runs on your Homey. Homey Cloud doesn't let apps run tools.

**Why no live video on Cloud?** Both routes to the picture (the camera's own RTSP, and the app's
relay) start inside your home network, and a datacenter can't reach in.

The **Event image** comes from eufy's cloud with the detection, so it works everywhere. For
notifications with a picture, it's the one to use anyway.
