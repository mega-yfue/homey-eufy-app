/**
 * Naming the person a camera recognised.
 *
 * eufy tells you two different things and the wire keeps them apart: `IDENTITY_PERSON_DETECTION`
 * (3111) is someone the account has enrolled, `STRANGER_PERSON_DETECTION` (3112) is someone it has
 * not. The SDK already maps those to `personDetected` and `strangerDetected`. What it does not carry
 * is WHO — `PushSemanticEvent` is `deviceSn`, `stationSn`, `eventType` and a thumbnail, and the
 * identity fields are dropped on the way through.
 *
 * They are still reachable: the SDK's `push` event carries the whole parsed `PushPayload`, and it is
 * emitted synchronously immediately before the semantic events decoded from that same message. So
 * this does not correlate two streams by timing — it reads the payload that produced the event.
 *
 * Turning an id into a name is `eufy.api.getFaces()`, documented as "the lookup table for naming a
 * recognised person", keyed by `ai_user_id` — the same id the push calls `person_id`.
 *
 * **Two things here are not verified**, and both fail soft rather than inventing a name:
 *
 *   - The identity fields are declared on `PushPayload` as "optional; present on newer
 *     cameras/doorbells", none marked verified. A device that sends none produces no token.
 *   - The `get_faces` RESPONSE SHAPE is untyped in the SDK (`Promise<any>`). {@link namesFromRoster}
 *     therefore walks the response for anything carrying `ai_user_id` and tries the name fields a
 *     roster plausibly uses, rather than assuming one. When it finds ids but no name field it logs
 *     the keys it did see, once — which is how the real shape gets pinned down on hardware instead
 *     of guessed here.
 *
 * Both now report the same way. A push that identifies nobody hands its own keys to
 * {@link FaceRoster.noteUnclaimedPush}, because a camera reporting an id under a key
 * {@link personClaimFrom} does not read produces exactly the blank token an unrecognised person
 * does, and nothing else tells the two apart.
 *
 * **An account whose faces live on its HomeBase has no cloud roster at all**, which is the common
 * case and the one that wrote `Person 1` on every tile: `get_faces` "returns an empty roster for
 * accounts whose faces live on the HomeBase — the P2P database path carries the real roster", and
 * `get_faces_by_ids` answers `200/10000` for the same ids. The station's own `person_basic_info`
 * table is where those names are, and {@link FaceRosterOptions.stations} is the app's way to it.
 * That read is P2P and slow, so it is the LAST source tried and the wait on it is bounded — see
 * {@link FaceRoster.nameFor}.
 */

/** What a push claimed about who was seen. */
export interface PersonClaim {
  /** Enrolled-face ids the push named. Empty when it identified nobody. */
  ids: number[];
  /** A name the push carried outright, if it did. */
  name?: string;
}

/** What one push said about who was seen: its claim, or the keys it carried when it made none. */
export interface SeenPerson {
  claim?: PersonClaim;
  unclaimedKeys?: string[];
}

/** Read a numeric id out of a field that may be a number, or a string holding one. */
function idOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/** Name fields a face roster plausibly uses. Tried in order; see the module note on the shape. */
const NAME_FIELDS = ['ai_user_name', 'nick_name', 'nickname', 'user_name', 'name', 'person_name'];

/**
 * The keys a push carries a recognised person's name under, in the order they are tried.
 *
 * All three are read because which one is filled in depends on the push SHAPE, not on taste.
 * `eufy-security-client`, which names people off the push alone, maps every one of them onto its
 * single `person_name`: `nick_name` for a HomeBase 3 or T8030-attached camera, for a lock and for a
 * server push, and `f` falling back to `nick_name` for the generic shape.
 *
 * `nick_name` was once excluded here, on the reasoning that the SDK groups it with `name`,
 * `device_name` and `n` — the camera's own identity. That was wrong, and wrong for exactly the
 * hardware this app runs on: in the HomeBase 3 payload `name` is the DEVICE and `nick_name` is the
 * PERSON, sitting in the same object as the `person_id` this app already reads out of it. `PushPayload`
 * is one flat superset of every shape's keys, so its grouping cannot say which of them a given push
 * means; only a shape that has been read against hardware can.
 *
 * The camera's own `name`, `device_name` and `n`, and the account holder's `user_name`, stay out.
 * That is the distinction {@link NAME_FIELDS} cannot draw: at the top of a push those keys describe
 * the device, while inside a face record the same spellings describe the person.
 *
 * A push filling in none of them may still name the person in its notification text (see
 * {@link nameFromContent}), or report `person_id` alone — the common case on a station-attached
 * fleet, where the name lives in the HomeBase's own table rather than in the push.
 */
const PUSH_NAME_FIELDS = ['person_name', 'f', 'nick_name'];

/**
 * Labels that name the CLASS rather than the human — a placeholder, never somebody's name.
 *
 * `stranger<n>` carries the digits because that is the station's OWN placeholder: the SDK says
 * `person_basic_info` auto-assigns `stranger\d+` to a face nobody has named, so `stranger3` in a
 * roster row means "unfamiliar", not a person called that.
 */
const GENERIC_PERSON = /^(someone|stranger\d*|unknown|unknown person|person)$/i;

/** The push ids that mean a person, and so the ones whose notification text names one. */
const PERSON_EVENT_TYPES = new Set([3102, 3111]);

/**
 * The name in a person push's notification line: "Front Door: Alex has been spotted" → `Alex`.
 *
 * The line the phone displays, and for a camera that fills in no name field it is the only place the
 * name appears at all. Anchored at the start, with an optional "<camera>: " prefix, and bounded on
 * both the line and the name so a pathological payload cannot drive the match.
 *
 * Gated on the person ids, because the same sentence shape carries a pet or a vehicle on another id
 * and the subject there is not a person. English only — the sentence is localised, and guessing a
 * pattern for a language nobody here can check would mine the wrong words out of it.
 */
function nameFromContent(p: Record<string, unknown>): string | undefined {
  const eventType = Number(p.event_type ?? p.a);
  if (!PERSON_EVENT_TYPES.has(eventType)) return undefined;
  const content = typeof p.content === 'string' ? p.content.trim() : '';
  if (!content || content.length > 300) return undefined;
  const match = /^(?:[^:]{1,100}:\s*)?(.{1,100}?)\s+(?:has been|was)\s+(?:spotted|detected)(?:\b|[.!])/i.exec(
    content,
  );
  return named(match?.[1]);
}

/** A trimmed name, or nothing for a blank, a number or a {@link GENERIC_PERSON} placeholder. */
function named(value: unknown): string | undefined {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || idOf(text) !== undefined || GENERIC_PERSON.test(text)) return undefined;
  return text;
}

/**
 * The names a doorbell's "Family Recognition" event lists, joined into one label.
 *
 * `objects` carries two different things under the one key, and only one of them is people: a plain
 * array holds the detected object CLASSES ("person", "vehicle") and names nobody, while
 * `{ names: [...] }` holds who was recognised. The list is joined rather than reduced to its first
 * entry because such an event can recognise more than one face at once, which is also how
 * `eufy-security-client` reads it.
 */
function namesFromObjects(p: Record<string, unknown>): string | undefined {
  const objects = p.objects;
  if (typeof objects !== 'object' || objects === null || Array.isArray(objects)) return undefined;
  const list = (objects as { names?: unknown }).names;
  if (!Array.isArray(list)) return undefined;
  const names = list.map(named).filter((name): name is string => name !== undefined);
  return names.length ? names.join(', ') : undefined;
}

/**
 * The person's name as the push gives it — the recognised-face list, else a name field, else its
 * notification line.
 *
 * {@link namesFromObjects} goes first because it is the only source that can name SEVERAL people,
 * and a push carrying it has already decided who was recognised; the scalar fields are the shapes
 * that name at most one.
 */
function pushName(p: Record<string, unknown>): string | undefined {
  const recognised = namesFromObjects(p);
  if (recognised) return recognised;
  for (const field of PUSH_NAME_FIELDS) {
    const value = named(p[field]);
    if (value) return value;
  }
  // `person` is typed `string | number`; a numeric one is a detection flag, not an id or a name.
  return named(p.person) ?? nameFromContent(p);
}

/** The first {@link NAME_FIELDS} entry this record fills in, if any. */
function nameOf(record: Record<string, unknown> | null | undefined): string | undefined {
  if (!record) return undefined;
  const field = NAME_FIELDS.find((f) => typeof record[f] === 'string' && (record[f] as string).trim());
  return field ? (record[field] as string).trim() : undefined;
}

/**
 * What a push says about the person, or `undefined` when it says nothing.
 *
 * **The push names the person, where it names one at all**, and no lookup is needed after it: the
 * name arrives beside `device_sn` and `event_type` in the same inner payload, so there is nothing to
 * resolve. Two shipping integrations read it that way and consult no roster anywhere — one takes
 * `f`, then `nick_name`; the other normalises `person_name`, `nick_name` and a doorbell's recognised
 * `objects.names` onto one field. None of those keys is declared on the SDK's `PushPayload` as a
 * person's name, and its index signature is what carries them through the parse, which is how this
 * app came to resolve ids against a face roster for a name already in its hand.
 *
 * All of them are tried, because which one is filled in depends on the push shape. See
 * {@link PUSH_NAME_FIELDS} for the order and for the camera's own name fields, which are NOT among
 * them.
 *
 * The ID fields are `person_id`, `face_id`, `face_ids` and the two face ARRAYS, and they are the
 * fallback for a push that names nobody. Which one a device populates is exactly what is not
 * established, so all of them are read; duplicates are dropped and order is kept.
 *
 * Not {@link NAME_FIELDS} in full, though. That list is right for a face RECORD, where every one of
 * its keys belongs to the person; at the TOP of a push `name`, `device_name` and `n` are the
 * device's and `user_name` is the account holder's, and reading those would put the camera's own
 * name in the token. `nick_name` is the key that sits on both sides of that line, and on the shapes
 * this app sees it is the person — see {@link PUSH_NAME_FIELDS}.
 *
 * **`person` is NOT one of them**, and reading it as one is what put "Person 1" in the token on every
 * single detection. It is an enrichment DESCRIPTOR: the SDK files it under "AI detection fields
 * (person/vehicle/pet/package)" beside `pet_type` and `vehicle_types`, types it `string | number` the
 * way it types `crying` and `sound_detection` — the fields that carry 1 for yes — and gives counting
 * its own `person_count` and identity its own `person_id`. A field that meant WHO would not be shaped
 * like the ones that mean WHETHER, and nothing in the SDK reads it. So a numeric `person` is dropped:
 * `1` there says a person was in the frame, and minting face id 1 out of it produced a name that was
 * wrong, confident and identical for everybody.
 *
 * A non-numeric STRING in `person` is still taken as a name, which is the one thing that field could
 * carry that no other does — except its own label. `objects` holds "detected object class names", so
 * `person` naming the class rather than the human is exactly the shape to expect, and a token reading
 * "person" is the same confident-wrong answer by another route; {@link GENERIC_PERSON} rejects that
 * and its siblings wherever a name comes from.
 *
 * Last, the push's own notification TEXT. A camera that fills in no name field still says "<name> has
 * been spotted" in the line the phone displays, and that sentence is the only place the name appears
 * for such a unit — which is why an integration that reads it gets names where one reading the fields
 * alone does not. English only, and deliberately: the sentence is localised, and a pattern guessed for
 * a language nobody here can check would mine the wrong words out of it.
 *
 * `ai_faces` and `familiar_faces` are the two ARRAY forms the SDK declares, and neither element shape
 * is verified (`familiar_faces` is `unknown[]` outright) — so both are walked the way
 * {@link namesFromRoster} walks the roster: take an id from whichever id field an entry fills in, and
 * a name from {@link NAME_FIELDS}, rather than assuming one spelling. A name found there is READ, not
 * guessed; an entry that matches nothing contributes nothing, which is the same failure as today.
 *
 * `seenKeys`, when given, collects the payload's own keys whenever the push named nobody — the push
 * twin of the roster's shape report. The identity fields are unverified and a device that populates
 * one this does not read is indistinguishable from a device that identified nobody; the keys are the
 * difference, and the only way to learn the real shape off hardware rather than guess it here.
 */
export function personClaimFrom(payload: unknown, seenKeys?: Set<string>): PersonClaim | undefined {
  const p = payload as Record<string, unknown> | null | undefined;
  if (!p || typeof p !== 'object') return undefined;

  let name: string | undefined;
  const ids: number[] = [];
  const add = (value: unknown): void => {
    const id = idOf(value);
    if (id !== undefined && !ids.includes(id)) ids.push(id);
  };

  name = pushName(p);

  add(p.person_id);
  add(p.face_id);
  if (Array.isArray(p.face_ids)) for (const v of p.face_ids) add(v);
  for (const key of ['ai_faces', 'familiar_faces']) {
    if (!Array.isArray(p[key])) continue;
    for (const entry of p[key] as unknown[]) {
      const face = entry as Record<string, unknown> | null;
      add(face?.face_id);
      add(face?.person_id);
      add(face?.ai_user_id);
      name ??= nameOf(face);
    }
  }

  if (!name && ids.length === 0) {
    for (const key of Object.keys(p)) seenKeys?.add(key);
    return undefined;
  }
  return { ids, ...(name ? { name } : {}) };
}

/**
 * Pull `id → name` pairs out of whatever `get_faces` answered.
 *
 * Shape-tolerant on purpose: the response is `any` in the SDK, so this recurses for objects carrying
 * `ai_user_id` rather than assuming where the list lives. `seenKeys` collects the keys of entries
 * that had an id but no recognisable name, so a caller can log the real shape once.
 */
export function namesFromRoster(response: unknown, seenKeys?: Set<string>): Map<number, string> {
  const names = new Map<number, string>();

  const walk = (node: unknown, depth: number): void => {
    if (!node || typeof node !== 'object' || depth > 6) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    const id = idOf(record.ai_user_id);
    if (id !== undefined) {
      const name = nameOf(record);
      if (name) names.set(id, name);
      else for (const key of Object.keys(record)) seenKeys?.add(key);
    }
    for (const value of Object.values(record)) walk(value, depth + 1);
  };

  walk(response, 0);
  return names;
}

/**
 * Pull `id → name` pairs out of a station's own `person_basic_info` rows.
 *
 * Separate from {@link namesFromRoster} because it reads a different table: the station keys a
 * person by `person_id`, the cloud by `ai_user_id`, and the row shape is STATED here — the SDK types
 * it — so there is nothing to walk for. A `stranger<n>` row is dropped by {@link GENERIC_PERSON},
 * which is the station saying it has no name for that face rather than offering one.
 */
export function namesFromStation(rows: unknown): Map<number, string> {
  const names = new Map<number, string>();
  if (!Array.isArray(rows)) return names;
  for (const row of rows) {
    const record = row as Record<string, unknown> | null;
    const id = idOf(record?.person_id);
    const name = named(record?.name);
    if (id !== undefined && name) names.set(id, name);
  }
  return names;
}

/**
 * The stations on an account: the parents its attached devices name.
 *
 * Derived from the topology the records already state rather than from a device class, and it is
 * the same test the SDK itself makes (`homeBaseAttached: stationSn !== sn`). A standalone camera is
 * its own `stationSn` and is deliberately left out: the SDK is explicit that a camera session
 * answers `-104` to this query, so asking one would cost a P2P connect and a timeout for an answer
 * that cannot arrive.
 */
export function stationsOf(devices: readonly { sn: string; stationSn?: string }[]): string[] {
  const stations = new Set<string>();
  for (const { sn, stationSn } of devices) if (stationSn && stationSn !== sn) stations.add(stationSn);
  return [...stations];
}

export interface FaceRosterOptions {
  /** `eufy.api.getFaces()`. Answers the account's enrolled faces, in a shape this does not assume. */
  fetch(): Promise<unknown>;
  /**
   * `eufy.api.getFacesByIds()`. Answers the records for SPECIFIC ids — the SDK's own words for it are
   * "resolve specific AI face ids (e.g. a push `person_id`) → face records", which is this module's
   * question exactly. Asked only when the listed roster did not hold the id.
   *
   * Worth asking separately because the two endpoints do not see the same thing. `getFaces` lists one
   * GROUP — `ai_group_id: 0`, the SDK's fixed default — while `get_faces_by_ids` takes ids and no
   * group at all, so an account whose faces sit in another group answers an empty LIST and a perfectly
   * good RECORD. Optional: a caller that cannot reach the endpoint keeps the listed roster alone.
   */
  resolve?(ids: readonly number[]): Promise<unknown>;
  /**
   * The rows every STATION on the account holds in its own `person_basic_info` table, merged.
   *
   * The last source and the only one that can answer for an account whose faces were never uploaded
   * — which is most of them. It is P2P rather than HTTP, so it costs a station connect and a query
   * where the two cloud endpoints cost a request; {@link FaceRoster.nameFor} bounds what a detection
   * waits for it. Merged account-wide because faces are: a person enrolled once is recognised by
   * every camera, whichever base it hangs off.
   *
   * Optional, like {@link resolve}: an app whose SDK does not expose the read keeps the cloud paths.
   */
  stations?(): Promise<unknown>;
  /** No more than one refresh per this many ms, so an unknown id cannot become a request per push. */
  minRefreshMs?: number;
  /** How long one detection waits on the station read. Default {@link DEFAULT_STATION_WAIT_MS}. */
  stationWaitMs?: number;
  log?(...args: unknown[]): void;
  now?(): number;
}

/**
 * `false` after `ms` — the losing half of a bounded wait.
 *
 * Unref'd: the budget is only a give-up point, never work in its own right, and a pending timer that
 * holds the event loop open is a Homey app that will not shut down.
 */
function waited(ms: number): Promise<false> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(false), ms).unref?.();
  });
}

const DEFAULT_MIN_REFRESH_MS = 300_000;

/**
 * How long a detection waits on the station read before answering `Person <id>`.
 *
 * A trigger is what is waiting: `tokensFor` is awaited before the Flow card fires, so every ms here
 * is a doorbell Flow that has not run yet. The station read is a P2P connect plus a query and the
 * SDK gives it 15 s, which is far past what a Flow can absorb — so the WAIT is bounded and the READ
 * is not. It carries on in the background and its names are in hand for the next detection, which
 * is why a first detection after a restart can read `Person 1` and the ones after it a name.
 */
const DEFAULT_STATION_WAIT_MS = 2_000;

/**
 * The account's enrolled faces, cached.
 *
 * Refreshed on a miss rather than on a timer: the roster only changes when someone enrols a face,
 * and the first detection of that person is exactly when the app finds out. Rate-limited so a device
 * that reports an id the roster genuinely does not hold — which is what happens on a HomeBase-3
 * account, where `getFaces` "returns an empty roster … the faces live on the HomeBase" — costs one
 * request every few minutes rather than one per detection.
 */
export class FaceRoster {
  private names = new Map<number, string>();
  /** `-Infinity` until the first fetch, so the rate limit cannot suppress it. */
  private lastFetchAt = Number.NEGATIVE_INFINITY;
  private loading?: Promise<void>;
  private warnedShape = false;

  constructor(private readonly opts: FaceRosterOptions) {}

  /**
   * The best name available for a claim.
   *
   * A name the push carried wins outright — no request needed. Otherwise the three sources are tried
   * cheapest first: the cached cloud roster (refreshed once if the id is unknown), then the cloud id
   * endpoint, then the stations' own tables. `Person 12` is the honest fallback for an id with no
   * name behind it: something WAS recognised, and pretending otherwise loses that. `undefined` means
   * the push identified nobody at all.
   *
   * The station read is last because it is the expensive one, and it is the only one that answers
   * for an account whose faces were never uploaded. A detection waits {@link
   * DEFAULT_STATION_WAIT_MS} on it and no longer; the read itself is not cut short, so a name it
   * arrives at late is cached for the next detection rather than thrown away.
   */
  async nameFor(claim: PersonClaim | undefined): Promise<string | undefined> {
    if (!claim) return undefined;
    if (claim.name) return claim.name;
    if (claim.ids.length === 0) return undefined;

    const known = this.lookup(claim.ids);
    if (known) return known;

    await this.refresh();
    const listed = this.lookup(claim.ids);
    if (listed) return listed;

    // The listed roster does not hold it. Ask about the id ITSELF before giving up — see
    // `FaceRosterOptions.resolve` for why the two endpoints can disagree.
    const resolved = await this.askById(claim.ids);
    if (resolved) return resolved;

    const settled = await this.askStations();
    const enrolled = this.lookup(claim.ids);
    if (enrolled) return enrolled;

    // Only once the station has actually answered: a read still in flight has said nothing yet, and
    // this line latches, so reporting it now would fix the wrong cause in the log for the whole run.
    if (settled) this.noteUnnamedId(claim.ids);
    return `Person ${claim.ids[0]}`;
  }

  /**
   * Read every station's table, and say whether the answer is in.
   *
   * `true` means there is nothing more to wait for — the read finished, or no station source is
   * wired at all. `false` means it is still running: the caller answers without it, and the names
   * land in {@link stationNames} for the next detection.
   *
   * Rate-limited and coalesced exactly as {@link refresh} is, and for the same reason doubled: the
   * read is far more expensive here, and a fleet of cameras seeing one unknown face in the same tick
   * must open one round of station sessions between them, not one each.
   */
  private async askStations(): Promise<boolean> {
    if (!this.opts.stations) return true;
    if (!this.stationLoading) {
      const now = this.opts.now?.() ?? Date.now();
      if (now - this.lastStationAt < (this.opts.minRefreshMs ?? DEFAULT_MIN_REFRESH_MS)) return true;
      this.lastStationAt = now;
      this.stationLoading = this.loadStations().finally(() => {
        this.stationLoading = undefined;
      });
    }
    return await Promise.race([this.stationLoading.then(() => true), waited(this.stationWaitMs)]);
  }

  private get stationWaitMs(): number {
    return this.opts.stationWaitMs ?? DEFAULT_STATION_WAIT_MS;
  }

  /** Merged rather than replaced: a station that did not answer must not drop the one that did. */
  private async loadStations(): Promise<void> {
    try {
      const found = namesFromStation(await this.opts.stations?.());
      for (const [id, name] of found) this.stationNames.set(id, name);
      // Only when it found something. A read that came back empty is the same line as an SDK with
      // no station read at all, and a log that says "station roster" for neither helps nobody;
      // `noteUnnamedId` reports what the stations held on the path where that matters.
      if (found.size) this.opts.log?.(`station roster: ${found.size} name(s), ${this.stationNames.size} held`);
    } catch (err) {
      this.opts.log?.('station face roster unavailable', err);
    }
  }

  /** Names read off the stations, kept apart from the cloud's so a cloud refresh cannot drop them. */
  private readonly stationNames = new Map<number, string>();
  private lastStationAt = Number.NEGATIVE_INFINITY;
  private stationLoading?: Promise<void>;

  /**
   * Ask the id endpoint about ids the listed roster did not hold.
   *
   * Once per id, not once per detection: an id that comes back with nothing is remembered as asked,
   * because the answer will not change until somebody enrols that face — at which point the listed
   * roster's own refresh is the thing that finds it. Without that, a camera reporting an id this
   * account genuinely has no record of would buy one request per person who walks past.
   *
   * Failures are swallowed like the roster's own: a naming lookup must never cost the detection.
   */
  private async askById(ids: readonly number[]): Promise<string | undefined> {
    const unasked = ids.filter((id) => !this.asked.has(id));
    if (!this.opts.resolve || !unasked.length) return undefined;
    for (const id of unasked) this.asked.add(id);

    try {
      for (const [id, name] of namesFromRoster(await this.opts.resolve(unasked))) this.names.set(id, name);
    } catch (err) {
      this.opts.log?.('face lookup by id unavailable', err);
      // A failure is not an answer, so these stay askable.
      for (const id of unasked) this.asked.delete(id);
      return undefined;
    }
    return this.lookup(ids);
  }

  /** Ids already put to {@link FaceRosterOptions.resolve}, answered or not. */
  private readonly asked = new Set<number>();

  /**
   * An id the roster could not name, reported ONCE with the size of the roster that failed to hold it.
   *
   * Reported only once BOTH lookups have missed — the listed roster and then the id endpoint — so the
   * line means "the cloud does not know this face", not "the first place I looked did not".
   *
   * The gap the first pass at this left: a push that named NOBODY reported its keys, and a push that
   * named somebody the roster could not place reported nothing at all — which is the case a user
   * actually sees, because it is the one that puts "Person 1" on the tile. The roster's size
   * separates what is left into its causes. EMPTY, with the id endpoint silent too, is the HomeBase
   * account the SDK documents: the faces are not in the cloud to be fetched at all, and the station
   * read is the answer — so the line says whether that read ran and what it held. A roster with
   * entries that does not hold this id, which neither the id endpoint nor the stations can place, is
   * the push and the account disagreeing about the id space — and that one would be a fix here.
   */
  private noteUnnamedId(ids: readonly number[]): void {
    if (this.warnedUnnamed) return;
    this.warnedUnnamed = true;
    this.opts.log?.(
      `face roster holds ${this.names.size} name(s) and none for id(s)`,
      ids.join(', '),
      this.opts.resolve ? '(asked by id too)' : '(no id lookup wired)',
      this.opts.stations ? `(stations held ${this.stationNames.size})` : '(no station read wired)',
      this.names.size === 0 && this.stationNames.size === 0
        ? '— an empty roster is the HomeBase case'
        : '— the ids disagree',
    );
  }

  private warnedUnnamed = false;

  /** The first id with a name behind it, in either roster. */
  private lookup(ids: readonly number[]): string | undefined {
    for (const id of ids) {
      const name = this.names.get(id) ?? this.stationNames.get(id);
      if (name) return name;
    }
    return undefined;
  }

  private async refresh(): Promise<void> {
    // A load already in flight IS the refresh, whatever the clock says. The rate limit is below it
    // rather than above it because the two say different things: the limit exists to stop a second
    // REQUEST, not to hand a caller the unnamed fallback while the very roster it is waiting for is
    // already arriving. Checked first — as it was — it returned before the coalescing it was meant
    // to work with could be reached, so of two cameras seeing the same new face in the same tick,
    // one got "Alex" and the other "Person 12".
    if (this.loading) return this.loading;

    const now = this.opts.now?.() ?? Date.now();
    if (now - this.lastFetchAt < (this.opts.minRefreshMs ?? DEFAULT_MIN_REFRESH_MS)) return;
    this.lastFetchAt = now;

    // Coalesced: two cameras seeing the same new face at once must not both fetch the roster.
    this.loading = this.load().finally(() => {
      this.loading = undefined;
    });
    await this.loading;
  }

  private async load(): Promise<void> {
    try {
      const seenKeys = new Set<string>();
      const names = namesFromRoster(await this.opts.fetch(), seenKeys);
      // Merged, not replaced: a name the id endpoint found is not in this list, and its id is never
      // asked again, so replacing the map turned that person back into "Person <id>" for good.
      for (const [id, name] of names) this.names.set(id, name);
      if (!names.size && seenKeys.size && !this.warnedShape) {
        // ONCE. The roster answered with entries this does not know how to read a name out of, which
        // is the SDK's untyped response shape showing through — the keys are what a fix needs.
        this.warnedShape = true;
        this.opts.log?.('face roster: no name field found; entry keys were', [...seenKeys].join(', '));
      }
    } catch (err) {
      this.opts.log?.('face roster unavailable', err);
    }
  }

  /**
   * A `personDetected` push that identified nobody, reported ONCE with the keys it did carry.
   *
   * The twin of the roster's shape report in {@link load}, and it exists for the same reason: the
   * identity fields on `PushPayload` are declared unverified, so "this camera reports no id" and
   * "this camera reports one under a key {@link personClaimFrom} does not read" produce the same
   * blank token and nothing tells them apart. The keys do, and they are all a fix needs.
   *
   * Once per app run rather than per push: a camera that names nobody names nobody every time, and
   * the second line says nothing the first did not.
   */
  noteUnclaimedPush(keys: readonly string[] | undefined): void {
    if (this.warnedPushShape || !keys?.length) return;
    this.warnedPushShape = true;
    this.opts.log?.('a person detection carried no id this app reads; push keys were', keys.join(', '));
  }

  private warnedPushShape = false;

  /** What the roster currently holds, cloud and stations together. Tests, and a caller logging it. */
  get size(): number {
    return new Set([...this.names.keys(), ...this.stationNames.keys()]).size;
  }
}

/** Whether the detected person is the one a Flow names. An unrecognised person, or a blank name, is nobody. */
export function isPerson(detected: string, asked: unknown): boolean {
  const name = String(asked ?? '').trim().toLowerCase();
  return name !== '' && detected.trim().toLowerCase() === name;
}

/** Whether the detected person's name contains the text a Flow gives. Blank text matches nobody. */
export function personContains(detected: string, asked: unknown): boolean {
  const text = String(asked ?? '').trim().toLowerCase();
  return text !== '' && detected.toLowerCase().includes(text);
}
