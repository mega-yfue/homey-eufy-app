# FAQ

Answers to the questions that come up most on the
[community forum](https://community.homey.app/t/app-pro-eufy-security/44921). Every question has
its own link, so you can share an answer directly.

## Account & sign-in

### Do I still need a second eufy account?

**No.** Use your normal account. The old app needed a second account because Homey and your phone
presented the same device identity to eufy, so each sign-in kicked the other out. This app has its
own identity. [More on signing in](/how-it-works#signing-in).

### Why does the country matter?

eufy keeps accounts on separate regional servers (Europe and the US) and picks one from the country
**before** it checks your password. Choose the wrong country and the sign-in fails as if your
password were wrong. Choose the country the account was **registered** in, not where you are now.

### eufy shows me a picture with characters, or e-mails me a code

That's eufy's captcha and two-factor verification. Type what's asked and continue. eufy shows a
captcha after several failed sign-ins in a row, so if you keep getting one, double-check the
password and country first.

### I changed my eufy password / want to use another account

Open any device's settings and choose **Repair**. You sign in again there, and the new sign-in is
used for the whole app.

### Where is my password stored?

Your e-mail and password are stored in the app's private storage on your Homey and only ever sent to
eufy, the same way the eufy app sends them. Nothing is sent anywhere else.

## Devices

### My device isn't in the list when I add it

- Check you picked the right **tile**: a doorbell is under _Doorbells_, not _Cameras_.
- Check it shows up in the eufy app **on the same account**. A device shared with you from someone
  else's account shows up only if eufy lists it for your account.
- A device that's already added (from any tile) isn't offered again.
- eufy label printers aren't supported.

### Is my model supported?

Probably. The app has no model list. It builds each device from what eufy reports for it, so new
models usually work straight away. Cameras, doorbells and HomeBases have been tested on real
hardware. Locks, sensors, vacuums, mowers and lights work but have had less real-world testing,
so [reports](/troubleshooting#reporting-a-problem) are very welcome.

### A setting I see in the eufy app is missing

A control appears only once the device has **reported its value** to the app, and only if eufy
exposes it for that device. Some settings appear after the device first reports, so give a battery
device a day. Some settings are read-only on purpose: the app only offers a control when it knows
the device will actually accept the change.

### Why does my device show "No report from this device for …"?

It's been silent longer than that kind of device normally is (see the
[table](/how-it-works#is-a-device-online)). Check it's online in the eufy app. A camera behind a
HomeBase depends on that HomeBase being online.

## Detections & notifications

### I'm not getting person detections (or any detections)

The app can only pass on what eufy sends. Go through these in order:

1. **Does the eufy app get a notification for it?** If eufy itself doesn't notify, Homey won't hear
   about it either. Check the detection type is switched on for that camera in the eufy app.
2. **Is the camera armed for it?** In some guard modes a camera doesn't detect at all. Test in a
   mode where the eufy app notifies you.
3. **Does the device have the card?** A camera only gets cards for the detections it reports. See
   [Detections & Flows](/detections).
4. **Restarted the app recently?** Detections keep working after a restart, but give it a minute to
   reconnect.

### The detection sensor turns off by itself

That's on purpose: eufy never says when a detection ends, so the app clears it after the
**Detection reset time** (30 seconds by default). [Why](/detections#why-a-detection-sensor-turns-itself-off).

### My notification shows the wrong (previous) picture

Add the condition **A new Event image has arrived** before you send the picture.
[Example Flow](/detections#sending-the-right-picture).

### The Person token is empty

The camera didn't recognise the face, or the person isn't enrolled in face recognition in the eufy
app. Strangers trigger _An unrecognised person was detected_ instead.

## Video & images

### Can I watch live video from a battery camera?

**Yes**, on a Homey Pro. The old app couldn't. If your station refuses RTSP (a **HomeBase 3** does),
set **Live video** to **RTSP, or relay through this app if it fails**.
[How live video works](/video#live-video).

### Do I have to switch on RTSP in the eufy app?

**No.** The app switches it on when you watch and off again after about a minute.

### Why is the first snapshot so slow?

The app downloads ffmpeg (about 57 MB) the first time. After that, snapshots are quick.
[More](/video#the-first-snapshot-is-slow).

### Can I use the stream in VLC, Blue Iris or my NAS?

After you've opened live video once, the **RTSP address** is in the device settings. It's only live
while RTSP is switched on, though. For a recorder, switch RTSP on in the eufy app yourself; this app
won't switch off a stream it didn't switch on.

### Does this drain my battery cameras?

Not on its own. Detections and Event images arrive by push without waking the camera, and battery
cameras are never kept connected. **Snapshots and live video do wake the camera**, so a Flow that
takes a snapshot every few minutes will drain it. [More](/how-it-works#battery-cameras).

### Recording? Two-way talk?

Not yet.

## Moving over

### Do I have to start from scratch?

You re-add devices and rebuild Flows. A Homey device belongs to the app it was made in, so nothing
can carry them over. You don't have to do it all at once: the old and new apps run side by side.
[Moving from the old apps](/migration).

### Will the old Eufy Security app keep working?

For a while. eufy is shutting down the old interface it's built on, and some features may stop
without warning. That's the reason this app exists.

### Robot vacuums: can I clean a specific room?

Not yet. Room and zone cleaning are planned. You can already run your own **cleaning scenes** from
the eufy app, set suction, and start, pause and dock.
