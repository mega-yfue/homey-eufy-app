# LAN discovery

**Verdict:** eufy devices are found on the LAN by MAC prefix. This puts the app under Homey's
_Discovered Devices_ row. Tapping it starts the same pair flow as before, because only the eufy account
holds the P2P credentials a device needs.

## Strategy

Homey offers three discovery strategies: `mdns-sd`, `ssdp` and `mac`.

- **mDNS:** a eufy device advertises only when HomeKit is enabled on it, as `_hap._tcp`. Its `id=` is
  the random HomeKit pairing id, not a MAC. That is too narrow to base discovery on.
- **SSDP:** no eufy reply was observed.
- **MAC:** this is the strategy used. `.homeycompose/discovery/eufy.json` holds the prefixes, and the
  `eufy` driver template opts every driver in.

## Prefixes

Every prefix in the list is registered in the IEEE OUI registry to **Smart Innovation LLC, Shenzhen**.

| Prefix     | Evidence                                                                                                               |
| ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| `04:17:B6` | Read off a maintainer's Indoor Cam 2K and HomeBase 3 (`arp`, own LAN), and matched by Homey's discovery                |
| `8C:85:80` | eufy community reports for indoor cameras and a wired doorbell, and matched by Homey's discovery on a maintainer's LAN |
| `10:2C:B1` | Same IEEE registrant; not yet observed on a eufy unit                                                                  |
| `2C:8D:48` | Same IEEE registrant; not yet observed on a eufy unit                                                                  |
| `90:BF:D9` | Same IEEE registrant; not yet observed on a eufy unit                                                                  |

## Excluded on purpose

- **Wi-Fi chip vendors.** A maintainer's robot vacuum reported `6C:22:1A`, which is registered to
  AltoBeam Inc. AltoBeam is a Wi-Fi chip vendor that sells to many brands. Matching its prefix would
  surface the eufy tile for unrelated devices, so it is left out. Products like that one are simply not
  discovered, and they still pair from the brand list.

## Observed on a Homey Pro

Logging `getDiscoveryResults()` while running the app with `homey app run` returned three units on one
LAN: two under `04:17:B6` and one under `8C:85:80`. So the strategy matches. The _Discovered Devices_
row still did not show the app while it was only installed from the CLI.

## Limits

- **Devices behind a HomeBase are never seen.** Cameras and doorbells attached to a HomeBase use its
  private radio, so only the HomeBase itself appears on the LAN.
- **Homey Cloud has no LAN discovery.** The manifest entry is inert there.
- **Discovery results are not matched to paired devices.** Paired devices keep `data.sn`, and
  `Device.onDiscoveryResult` matches on `data.id` by default, so no result is ever claimed by a
  paired device. Feeding the discovered address into the SDK's `localAddresses` would be its own
  change.
