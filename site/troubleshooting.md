# Troubleshooting

## What the messages mean

| Message on the device | What's going on | What to do |
| --- | --- | --- |
| _Not signed in to eufy. Repair this device to sign in again._ | The app lost its eufy session and couldn't get it back by itself. | [Repair](#not-signed-in-to-eufy) |
| _Could not sign in to eufy. Check your e-mail address, password, and that the country matches…_ | eufy refused the sign-in. | Check the [country](/faq#why-does-the-country-matter) first, then the password. |
| _Homey could not reach eufy's servers…_ (while signing in) | Homey got no answer from eufy, so your password and country weren't checked. | Allow `eufy.com` and `eufylife.com` in your ad blocker, DNS filter (Pi-hole, AdGuard) or firewall. |
| _eufy returned no devices for this account…_ (while adding a device) | You're signed in, but eufy's server for the chosen country has no devices for your account. | Close the window, add the device again and choose the [country](/faq#why-does-the-country-matter) the account was registered in. If the country is right, check that any shared device was accepted in the eufy app. |
| _Setting up this device…_ | The app has just started and is connecting. | Wait a minute. |
| _No report from this device for …_ | The device has been silent unusually long. | Check it in the eufy app. [Details](/how-it-works#is-a-device-online) |
| _This device could not be reached._ | A control couldn't be delivered. | Check the device (and its HomeBase) is online. |
| _The device did not respond in time._ | The device was reached but didn't answer. Common with sleeping battery devices. | Try again. |
| _This device does not support that action._ | eufy doesn't offer that control for this model. | — |
| _This camera is switched off. Switch it on to see live video._ | The camera is switched off in eufy. | Switch it on. |
| _Always on is enabled in this device's settings, …_ | Homey was asked to switch off a camera or doorbell set to stay on. | Turn off **Always on** in the device settings. |

## Not signed in to eufy

1. Open the device's settings and choose **Repair**.
2. Choose the country, sign in, and complete the captcha or code if asked.

One repair signs in the whole app again, not just that device.

**Keeps happening?** Something else may be signing in with the same identity and pushing Homey out.
Do you have the app on two Homeys with the same account, or a restored backup? The app waits longer
between each attempt to sign in again, so it doesn't trigger eufy's captcha.

## Live video doesn't start

Read **Live video status** in the device settings (under _Advanced_). It says what the app tried and
why it stopped:

- **Station refuses RTSP** (for example a HomeBase 3 on older firmware): update the HomeBase in the eufy
  app. If it still refuses, choose **RTSP, or relay through this app if it fails**.
- **This Homey doesn't support video**: you need a Homey Pro 2023 or newer, a Pro mini or a
  Self-Hosted Server.
- **The picture stops after about five minutes**: that's the camera's own limit. See
  [the five-minute limit](/video#the-five-minute-limit).
- **Another camera on the same HomeBase is streaming**: a HomeBase serves one RTSP stream at a
  time.
- **Homey and the camera are on different networks** (VLAN, guest network): Homey reaches the
  camera over your local network, so they need to see each other.
- **Homey Cloud**: no live video. See [Pro, Self-Hosted Server and Cloud](/pro-vs-cloud).

## Snapshot stays on the old picture

- The first snapshot downloads ffmpeg (~57 MB), so give it a minute.
- A sleeping battery camera can take a while to wake. Try again.
- If the camera can't be reached, the tile keeps showing the last good picture, on purpose.

## The app restarts or runs out of memory

A Homey Pro caps each app at 150 MB. The **relay** normally runs in a separate worker that doesn't
count towards it, but if that worker can't start the app relays the video itself, and that uses a
lot. If it keeps happening and you relay several cameras, set the ones you watch least back to **The
camera's own RTSP only** or **Off**, and [report it](#reporting-a-problem) with a diagnostic report.

## Reporting a problem

[Open an issue on GitHub](https://github.com/mega-yfue/homey-eufy-app/issues) with:

1. **The device model**. If you include the **Device serial number** from the device settings, the
   first five characters (for example `T8214…`) are enough to identify the model; you don't need to
   post the rest publicly.
2. **What you expected**, and **what happened**.
3. For a sign-in problem, **the country you picked**.
4. A **diagnostic report**: in the Homey app, open _More → Apps → Anker Eufy → Send diagnostic report_,
   and paste the code you get into the issue.

::: warning Don't post
Your eufy password, or the **RTSP address** from device settings: it contains a password.
:::
