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

/**
 * What a push says about the person, or `undefined` when it says nothing.
 *
 * `person` is typed `string | number` by the SDK and is the one field that might be a name outright —
 * so a non-numeric string there is taken as one, and a numeric one as an id. Every other field is an
 * id. Ids are collected from all of them because which one a device populates is exactly what is not
 * established; duplicates are dropped and order is kept.
 */
export function personClaimFrom(payload: unknown): PersonClaim | undefined {
  const p = payload as Record<string, unknown> | null | undefined;
  if (!p) return undefined;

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
  if (Array.isArray(p.ai_faces)) {
    for (const face of p.ai_faces) add((face as Record<string, unknown> | null)?.face_id);
  }

  if (!name && ids.length === 0) return undefined;
  return { ids, ...(name ? { name } : {}) };
}

/** Name fields a face roster plausibly uses. Tried in order; see the module note on the shape. */
const NAME_FIELDS = ['ai_user_name', 'nick_name', 'nickname', 'user_name', 'name', 'person_name'];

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
      const field = NAME_FIELDS.find((f) => typeof record[f] === 'string' && (record[f] as string).trim());
      if (field) names.set(id, (record[field] as string).trim());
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
    const now = this.opts.now?.() ?? Date.now();
    if (now - this.lastFetchAt < (this.opts.minRefreshMs ?? DEFAULT_MIN_REFRESH_MS)) return;
    this.lastFetchAt = now;

    // Coalesced: two cameras seeing the same new face at once must not both fetch the roster.
    this.loading ??= this.load().finally(() => {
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

  /** What the roster currently holds. Tests, and a caller that wants to log it. */
  get size(): number {
    return this.names.size;
  }
}
