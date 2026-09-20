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
 * **A HomeBase account gets `Person <id>` and there is nothing this repo can do about it.** The SDK
 * is explicit that `get_faces` "returns an empty roster for accounts whose faces live on the
 * HomeBase — the P2P database path carries the real roster", and that path is
 * `P2PSession.requestFaces()`: a `CMD_DATABASE` query of `person_basic_info` answering
 * `{person_id, name, relation, group_id, …}`. It is verified there and it is unreachable from here —
 * `P2PSession` is not exported and no facade method wraps it. So the name of an enrolled face on
 * such an account is an SDK fact this app cannot yet ask for, and the fallback below is the honest
 * answer until `eufy-sdk` publishes one.
 */

/** What a push claimed about who was seen. */
export interface PersonClaim {
  /** Enrolled-face ids the push named. Empty when it identified nobody. */
  ids: number[];
  /** A name the push carried outright, if it did. */
  name?: string;
}

/** Read a numeric id out of a field that may be a number, or a string holding one. */
function idOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/** Name fields a face roster plausibly uses. Tried in order; see the module note on the shape. */
const NAME_FIELDS = ['ai_user_name', 'nick_name', 'nickname', 'user_name', 'name', 'person_name'];

/** The first {@link NAME_FIELDS} entry this record fills in, if any. */
function nameOf(record: Record<string, unknown> | null | undefined): string | undefined {
  if (!record) return undefined;
  const field = NAME_FIELDS.find((f) => typeof record[f] === 'string' && (record[f] as string).trim());
  return field ? (record[field] as string).trim() : undefined;
}

/**
 * What a push says about the person, or `undefined` when it says nothing.
 *
 * `person` is typed `string | number` by the SDK and is the one field that might be a name outright —
 * so a non-numeric string there is taken as one, and a numeric one as an id. Every other field is an
 * id. Ids are collected from all of them because which one a device populates is exactly what is not
 * established; duplicates are dropped and order is kept.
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

  if (typeof p.person === 'string' && p.person.trim() && idOf(p.person) === undefined) {
    name = p.person.trim();
  } else {
    add(p.person);
  }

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

export interface FaceRosterOptions {
  /** `eufy.api.getFaces()`. Answers the account's enrolled faces, in a shape this does not assume. */
  fetch(): Promise<unknown>;
  /** No more than one refresh per this many ms, so an unknown id cannot become a request per push. */
  minRefreshMs?: number;
  log?(...args: unknown[]): void;
  now?(): number;
}

const DEFAULT_MIN_REFRESH_MS = 300_000;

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
   * A name the push carried wins outright — no request needed. Otherwise the roster is consulted, and
   * refreshed once if the id is unknown. `Person 12` is the honest fallback for an id with no name
   * behind it: something WAS recognised, and pretending otherwise loses that. `undefined` means the
   * push identified nobody at all.
   */
  async nameFor(claim: PersonClaim | undefined): Promise<string | undefined> {
    if (!claim) return undefined;
    if (claim.name) return claim.name;
    if (claim.ids.length === 0) return undefined;

    const known = this.lookup(claim.ids);
    if (known) return known;

    await this.refresh();
    return this.lookup(claim.ids) ?? `Person ${claim.ids[0]}`;
  }

  /** The first id with a name behind it. */
  private lookup(ids: readonly number[]): string | undefined {
    for (const id of ids) {
      const name = this.names.get(id);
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
      if (names.size) this.names = names;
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

  /** What the roster currently holds. Tests, and a caller that wants to log it. */
  get size(): number {
    return this.names.size;
  }
}
