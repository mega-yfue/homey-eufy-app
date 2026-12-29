# Does a T81A0 serve RTSP, although it does not report the switch?

**Status: answered, no. Measured on one standalone T81A0 through a user's diagnostics reports, 2026-12-29.
Live video on this model is the relay's job.**

The SDK binds its RTSP control only on a camera that reports the publish switch (1145). A T81A0 does not
report it, and its settings bundle has no such setting. A temporary run in builds 0.30.6 to 0.30.10 sent the
commands anyway, in the order the eufy app sets RTSP up for the first time.

| Step | What the camera did |
| --- | --- |
| Store a login (1287) | answered 0 |
| Publish switch on (1145) | answered 0 |
| Test stream on (1146) | answered 0 |
| Report its address | nothing in 50 s |
| TCP 554 before and after | `ECONNREFUSED` both times |
| Switch and test stream off | answered 0 |

The refusal is what settles it: the camera was awake and reachable, and nothing listened.

**A result of 0 is not evidence that a camera supports a command.** This one accepted all three and did
nothing with them, so an accepted write must not be used to decide that a device has a feature.
