# App-owned capability glyphs

Glyphs `lib/capability-icon.ts` names that [Bootstrap Icons](https://icons.getbootstrap.com/) does
not ship. `tools/gen-capability-icons.ts` looks here only after the vendored set, so a name Bootstrap
covers is always Bootstrap's — this directory is the exception, not a second place to choose art.

Match what the vendored files are: a `16`-grid `viewBox`, `width`/`height` of `16`, and
`fill="currentColor"` on the root so Homey themes the glyph for free. They ship under this app's own
licence rather than Bootstrap's MIT; the `LICENSE` beside the vendored output covers only those.

- `paw.svg` — pet and dog detection. Bootstrap Icons has no animal at all, and the two rows drew a
  **heart** because of it: a detection labelled "Dog detected" beside a love-heart, which reads as
  something the camera felt rather than something it saw.
