import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FaceRoster, isPerson, namesFromRoster, namesFromStation, personClaimFrom, personContains, stationsOf } from '../lib/faces.js';

test('a push that names nobody makes no claim', () => {
  assert.equal(personClaimFrom(undefined), undefined);
  assert.equal(personClaimFrom({}), undefined);
  assert.equal(personClaimFrom({ device_sn: 'T8000P0000000000', event_type: 3101 }), undefined);
});

test('`person_name` on the push is the name, and needs no lookup at all', async () => {
  // It arrives beside `device_sn` and `event_type` in the same inner payload — `DoorbellPushData
  // .person_name` in eufy-security-client, which takes it straight to `DevicePersonName` in every
  // device branch and consults no roster anywhere. This app was resolving ids against `get_faces`
  // for a name already in its hand.
  assert.deepEqual(personClaimFrom({ person_name: 'Alex', event_type: 3111 }), { ids: [], name: 'Alex' });
  assert.deepEqual(personClaimFrom({ person_name: '  Alex  ', person_id: 1 }), { ids: [1], name: 'Alex' });
  assert.equal(personClaimFrom({ person_name: '   ' }), undefined);

  let calls = 0;
  const roster = new FaceRoster({
    fetch: async () => {
      calls += 1;
      return [];
    },
  });
  assert.equal(await roster.nameFor(personClaimFrom({ person_name: 'Alex', person_id: 1 })), 'Alex');
  assert.equal(calls, 0, 'a name on the push costs no request');
});

test('the push names the person under whichever key its shape fills in', () => {
  // Which key carries the name is the push SHAPE's business, so all three are read.
  // eufy-security-client normalises every one of them onto its single `person_name`.
  assert.deepEqual(personClaimFrom({ person_name: 'Alex' }), { ids: [], name: 'Alex' });
  assert.deepEqual(personClaimFrom({ f: 'Alex' }), { ids: [], name: 'Alex' });
  assert.deepEqual(personClaimFrom({ nick_name: 'Alex' }), { ids: [], name: 'Alex' });
  assert.deepEqual(personClaimFrom({ person_name: 'Alex', f: 'Sam' }), { ids: [], name: 'Alex' });
  assert.deepEqual(personClaimFrom({ f: 'Alex', nick_name: 'Sam' }), { ids: [], name: 'Alex' });
});

test('a HomeBase 3 push names the person in `nick_name`, beside the device in `name`', () => {
  // The shape this app's own fleet sends: `name` is the DEVICE, `nick_name` is the PERSON, and
  // `person_id` sits in the same object. Reading `nick_name` here is what makes the token a name
  // instead of `Person 1`; reading `name` would make it the camera's.
  assert.deepEqual(personClaimFrom({ name: 'Front Door', nick_name: 'Alex', person_id: 1 }), {
    ids: [1],
    name: 'Alex',
  });
});

test('a device-identity key is never read as the person', () => {
  // `name`/`device_name`/`n` are the CAMERA and `user_name` is the account holder.
  assert.equal(personClaimFrom({ name: 'Front Door', device_name: 'Front Door', n: 'Front Door' }), undefined);
  assert.equal(personClaimFrom({ user_name: 'someone@example.com' }), undefined);
});

test("a doorbell's Family Recognition event names everyone it recognised", () => {
  // `objects` is two different things under one key: the `{ names }` form is who was recognised,
  // a plain array is the detected object CLASSES and names nobody.
  assert.deepEqual(personClaimFrom({ objects: { names: ['Alex', 'Sam'] } }), { ids: [], name: 'Alex, Sam' });
  assert.deepEqual(personClaimFrom({ objects: { names: ['Alex'] }, nick_name: 'Sam' }), {
    ids: [],
    name: 'Alex',
  });
  assert.equal(personClaimFrom({ objects: ['person', 'vehicle'] }), undefined);
  assert.equal(personClaimFrom({ objects: { names: [] } }), undefined);
  assert.equal(personClaimFrom({ objects: { names: ['Unknown'] } }), undefined);
  assert.deepEqual(personClaimFrom({ objects: { names: ['Unknown', 'Alex'] } }), { ids: [], name: 'Alex' });
});

test('a placeholder label is not a name, wherever it comes from', () => {
  for (const label of ['Someone', 'stranger', 'Unknown', 'unknown person', 'person']) {
    assert.equal(personClaimFrom({ f: label }), undefined, label);
    assert.equal(personClaimFrom({ person_name: label }), undefined, label);
  }
  // And it does not mask a real id sitting beside it.
  assert.deepEqual(personClaimFrom({ f: 'Someone', person_id: 4 }), { ids: [4] });
});

test('a person push names the person in its notification line when no field does', () => {
  // The line the phone displays. For a camera that fills in no name field it is the only place the
  // name appears at all, which is why an integration reading it gets names where one reading the
  // fields alone does not.
  const spotted = (content: string, event_type = 3111) => personClaimFrom({ event_type, content });
  assert.deepEqual(spotted('Alex has been spotted'), { ids: [], name: 'Alex' });
  assert.deepEqual(spotted('Front Door: Alex has been spotted.'), { ids: [], name: 'Alex' });
  assert.deepEqual(spotted('Alex was detected'), { ids: [], name: 'Alex' });
  assert.deepEqual(spotted('Front Door: Alex was detected', 3102), { ids: [], name: 'Alex' });
  // `a` is the short spelling of the event type, and carries the same gate.
  assert.deepEqual(personClaimFrom({ a: 3111, content: 'Alex has been spotted' }), { ids: [], name: 'Alex' });
});

test('the notification line is read only where it is about a person', () => {
  // The same sentence shape carries a pet or a vehicle on another id, and the subject there is not a
  // person — so the gate is the id, not the wording.
  assert.equal(personClaimFrom({ event_type: 3106, content: 'Rex has been spotted' }), undefined);
  assert.equal(personClaimFrom({ content: 'Alex has been spotted' }), undefined, 'no id, no reading');
  // A placeholder subject is still a placeholder.
  assert.equal(personClaimFrom({ event_type: 3111, content: 'Someone has been spotted' }), undefined);
  // A line that says nothing of the shape, and one long enough to be worth refusing.
  assert.equal(personClaimFrom({ event_type: 3111, content: 'Motion at the front door' }), undefined);
  assert.equal(personClaimFrom({ event_type: 3111, content: `${'x'.repeat(301)} has been spotted` }), undefined);
});

test('a name field beats the notification line', () => {
  const claim = personClaimFrom({ event_type: 3111, f: 'Alex', content: 'Sam has been spotted' });
  assert.deepEqual(claim, { ids: [], name: 'Alex' });
});

test('a numeric `person` is a detection flag, not a face id', () => {
  // The "Person 1" report. `person` is an enrichment DESCRIPTOR — the SDK files it under the AI
  // detection fields beside `pet_type` and `vehicle_types`, shapes it like `crying` and
  // `sound_detection` which carry 1 for yes, and keeps `person_count` for counting and `person_id`
  // for identity. Read as an id it minted face 1 out of "yes, a person", so every detection on every
  // camera came back "Person 1" — wrong, confident and identical for everybody.
  assert.equal(personClaimFrom({ person: 1 }), undefined);
  assert.equal(personClaimFrom({ person: 1, event_type: 3101 }), undefined);
  // And with a real id beside it, the flag contributes nothing to the list.
  assert.deepEqual(personClaimFrom({ person: 1, person_id: 47 }), { ids: [47] });
});

test('a `person` naming its own class is the label, not somebody called Person', () => {
  // `objects` holds "detected object class names", so `person` carrying the class rather than the
  // human is exactly the shape to expect — and a token reading "person" is the same confident-wrong
  // answer by the other route.
  assert.equal(personClaimFrom({ person: 'person' }), undefined);
  assert.equal(personClaimFrom({ person: 'Person' }), undefined);
  assert.deepEqual(personClaimFrom({ person: 'Alex' }), { ids: [], name: 'Alex' });
});

test('an id is read from whichever field the device populated', () => {
  assert.deepEqual(personClaimFrom({ person_id: 12 }), { ids: [12] });
  assert.deepEqual(personClaimFrom({ face_id: 7 }), { ids: [7] });
  assert.deepEqual(personClaimFrom({ face_ids: [3, 4] }), { ids: [3, 4] });
  assert.deepEqual(personClaimFrom({ ai_faces: [{ face_id: 9, confidence: 0.8 }] }), { ids: [9] });
  // `person` is not among them, whatever it holds — see the flag test above.
  assert.equal(personClaimFrom({ person: '12' }), undefined);
});

test('several fields on one push collapse to one ordered list', () => {
  assert.deepEqual(personClaimFrom({ person_id: 12, face_id: 12, face_ids: [12, 5], ai_faces: [{ face_id: 8 }] }), {
    ids: [12, 5, 8],
  });
});

test('`person` carrying a name is taken as one, since it is the one field that might be', () => {
  assert.deepEqual(personClaimFrom({ person: 'Alex', person_id: 12 }), { ids: [12], name: 'Alex' });
  assert.deepEqual(personClaimFrom({ person: '  Alex  ' }), { ids: [], name: 'Alex' });
  assert.deepEqual(personClaimFrom({ person: '' }), undefined);
});

test('the roster is read out of whatever shape the endpoint answered', () => {
  // The response shape is untyped in the SDK, so the reader recurses rather than assuming a path.
  const nested = { data: { list: [{ ai_user_id: 3, nick_name: 'Alex' }, { ai_user_id: 4, name: 'Sam' }] } };
  assert.deepEqual([...namesFromRoster(nested)], [
    [3, 'Alex'],
    [4, 'Sam'],
  ]);
  assert.deepEqual([...namesFromRoster([{ ai_user_id: '9', ai_user_name: 'Robin' }])], [[9, 'Robin']]);
  assert.deepEqual([...namesFromRoster({ nothing: 'here' })], []);
});

test('an entry with an id but no readable name reports its keys, so the shape can be fixed', () => {
  const keys = new Set<string>();
  assert.equal(namesFromRoster([{ ai_user_id: 3, label_we_did_not_expect: 'Alex' }], keys).size, 0);
  assert.ok(keys.has('label_we_did_not_expect'));
});

test('a name on the push needs no request at all', async () => {
  let calls = 0;
  const roster = new FaceRoster({
    fetch: async () => {
      calls += 1;
      return [];
    },
  });
  assert.equal(await roster.nameFor({ ids: [], name: 'Alex' }), 'Alex');
  assert.equal(calls, 0);
});

test('an id is resolved against the roster, fetched once', async () => {
  let calls = 0;
  const roster = new FaceRoster({
    fetch: async () => {
      calls += 1;
      return [{ ai_user_id: 12, name: 'Alex' }];
    },
  });
  assert.equal(await roster.nameFor({ ids: [12] }), 'Alex');
  assert.equal(await roster.nameFor({ ids: [12] }), 'Alex');
  assert.equal(calls, 1, 'the second lookup is a cache hit');
});

test('an id with no name behind it still says someone was recognised', async () => {
  // The HomeBase-3 case: the SDK notes getFaces "returns an empty roster for accounts whose faces
  // live on the HomeBase". Losing the detection entirely would be worse than an unnamed one.
  const roster = new FaceRoster({ fetch: async () => [] });
  assert.equal(await roster.nameFor({ ids: [12] }), 'Person 12');
});

test('an unknown id does not become one request per detection', async () => {
  let calls = 0;
  let now = 0;
  const roster = new FaceRoster({
    fetch: async () => {
      calls += 1;
      return [];
    },
    minRefreshMs: 60_000,
    now: () => now,
  });

  await roster.nameFor({ ids: [12] });
  await roster.nameFor({ ids: [12] });
  await roster.nameFor({ ids: [13] });
  assert.equal(calls, 1);

  now = 61_000;
  await roster.nameFor({ ids: [12] });
  assert.equal(calls, 2, 'and it does try again later, in case the face was just enrolled');
});

test('two cameras seeing the same new face both get the name', async () => {
  // The coalescing case, and it used to name one of them and call the other `Person 12`. The rate
  // limit was checked BEFORE the in-flight load was joined, so the second caller returned the
  // fallback while the roster it needed was already on the wire.
  let calls = 0;
  let release = (): void => {};
  const roster = new FaceRoster({
    fetch: async () => {
      calls += 1;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return [{ ai_user_id: 12, name: 'Alex' }];
    },
    now: () => 0,
  });

  const both = Promise.all([roster.nameFor({ ids: [12] }), roster.nameFor({ ids: [12] })]);
  release();
  assert.deepEqual(await both, ['Alex', 'Alex']);
  assert.equal(calls, 1, 'and still only one request');
});

test('a push carrying an identity this app cannot read is reported once, with its keys', async () => {
  // The blank token is indistinguishable from an honest "nobody was recognised", so the keys are
  // the only way to learn which field a camera actually populates. Once per run: a camera that
  // names nobody names nobody every time.
  const logged: unknown[][] = [];
  const roster = new FaceRoster({ fetch: async () => [], log: (...args) => logged.push(args) });
  const seen = new Set<string>();
  assert.equal(personClaimFrom({ event_type: 3111, who_was_it: 12 }, seen), undefined);
  assert.deepEqual([...seen], ['event_type', 'who_was_it']);

  roster.noteUnclaimedPush([...seen]);
  roster.noteUnclaimedPush([...seen]);
  assert.equal(logged.length, 1);
  assert.match(String(logged[0]?.[1]), /who_was_it/);

  // A push that made a claim reports nothing, and neither does one with no keys to report.
  const quiet = new FaceRoster({ fetch: async () => [], log: (...args) => logged.push(args) });
  quiet.noteUnclaimedPush(undefined);
  quiet.noteUnclaimedPush([]);
  assert.equal(logged.length, 1);
});

test('an identity inside a face array is read, whichever array and whichever field', () => {
  // `ai_faces` and `familiar_faces` are the two array forms the SDK declares, and `familiar_faces`
  // is `unknown[]` outright — so both are walked for an id under any of the spellings, and for a
  // name under the same list the roster uses. A name found there is read, not invented.
  assert.deepEqual(personClaimFrom({ familiar_faces: [{ person_id: 4 }] }), { ids: [4] });
  assert.deepEqual(personClaimFrom({ familiar_faces: [{ ai_user_id: 5, nick_name: 'Robin' }] }), {
    ids: [5],
    name: 'Robin',
  });
  assert.deepEqual(personClaimFrom({ ai_faces: [{ face_id: 9, person_name: 'Sam' }] }), { ids: [9], name: 'Sam' });
  // An entry that matches nothing contributes nothing, rather than a made-up id.
  assert.equal(personClaimFrom({ familiar_faces: [{ shape: 'unknown' }] }), undefined);
});

test('a roster that will not load leaves the detection intact', async () => {
  const logged: unknown[] = [];
  const roster = new FaceRoster({
    fetch: async () => {
      throw new Error('463');
    },
    log: (...args) => logged.push(args),
  });
  assert.equal(await roster.nameFor({ ids: [12] }), 'Person 12');
  assert.equal(await roster.nameFor(undefined), undefined);
  // Two lines, once each: the roster would not load, and the id it therefore could not name.
  assert.equal(logged.length, 2);
  assert.match(String(logged[0]), /unavailable/);
  assert.match(String(logged[1]), /HomeBase case/);
});

test('an id the listed roster misses is put to the id endpoint before giving up', async () => {
  // `getFaces` lists ONE group — `ai_group_id: 0`, the SDK's fixed default — while `get_faces_by_ids`
  // takes ids and no group, so an account whose faces sit elsewhere answers an empty list and a
  // perfectly good record. Asking only the list called that account's whole household "Person <id>".
  let asked: readonly number[] | undefined;
  const roster = new FaceRoster({
    fetch: async () => [],
    resolve: async (ids) => {
      asked = ids;
      return [{ ai_user_id: 1, nick_name: 'Alex' }];
    },
  });
  assert.equal(await roster.nameFor({ ids: [1] }), 'Alex');
  assert.deepEqual(asked, [1]);
  // And it is cached like any other name — the second detection asks nothing.
  asked = undefined;
  assert.equal(await roster.nameFor({ ids: [1] }), 'Alex');
  assert.equal(asked, undefined);
});

test('an id the endpoint cannot place either is asked once, not once per detection', async () => {
  // The answer will not change until somebody enrols that face, and the listed roster's own refresh
  // is what finds it then. Without this, every stranger the camera mis-identifies buys a request.
  let calls = 0;
  const roster = new FaceRoster({
    fetch: async () => [],
    resolve: async () => {
      calls += 1;
      return [];
    },
    now: () => 0,
  });
  assert.equal(await roster.nameFor({ ids: [7] }), 'Person 7');
  assert.equal(await roster.nameFor({ ids: [7] }), 'Person 7');
  assert.equal(await roster.nameFor({ ids: [7] }), 'Person 7');
  assert.equal(calls, 1);
});

test('an id endpoint that fails leaves the detection intact', async () => {
  const logged: string[] = [];
  const roster = new FaceRoster({
    fetch: async () => [],
    resolve: async () => {
      throw new Error('463');
    },
    log: (...a) => logged.push(a.join(' ')),
  });
  assert.equal(await roster.nameFor({ ids: [3] }), 'Person 3');
  assert.ok(logged.some((line) => /face lookup by id unavailable/.test(line)));
});

test('a name found by id survives a roster refresh, and a failed lookup is asked again', async () => {
  let clock = 0;
  let fail = true;
  const roster = new FaceRoster({
    fetch: async () => [{ ai_user_id: 5, nick_name: 'Bob' }],
    resolve: async () => {
      if (fail) throw new Error('463');
      return [{ ai_user_id: 12, nick_name: 'Alex' }];
    },
    now: () => clock,
  });
  assert.equal(await roster.nameFor({ ids: [12] }), 'Person 12');
  fail = false;
  assert.equal(await roster.nameFor({ ids: [12] }), 'Alex', 'one failed lookup cost the id its name for good');
  // An unknown id much later refreshes the listed roster, which does not hold 12.
  clock = 24 * 3_600_000;
  await roster.nameFor({ ids: [99] });
  assert.equal(await roster.nameFor({ ids: [12] }), 'Alex', 'the refresh dropped a name it did not list');
});

test('an id the roster cannot name is reported once, and says which cause it is', async () => {
  // The gap the first pass left. A push that named NOBODY reported its keys; a push that named
  // somebody the roster could not place reported nothing — and that is the case a user actually
  // sees, because it is the one that writes "Person 1" on the tile. An empty roster is the
  // documented HomeBase account; a roster with entries that lacks the id is the push and get_faces
  // disagreeing about the id space, which would be a fix here.
  const run = async (entries: unknown[]) => {
    const logged: string[] = [];
    const roster = new FaceRoster({ fetch: async () => entries, log: (...a) => logged.push(a.join(' ')) });
    assert.equal(await roster.nameFor({ ids: [1] }), 'Person 1');
    assert.equal(await roster.nameFor({ ids: [1] }), 'Person 1');
    return logged;
  };

  const empty = await run([]);
  assert.equal(empty.length, 1, 'once per run, not once per detection');
  assert.match(empty[0]!, /holds 0 name\(s\)/);
  assert.match(empty[0]!, /HomeBase case/);

  const mismatched = await run([{ ai_user_id: 90210, name: 'Alex' }]);
  assert.match(mismatched[0]!, /holds 1 name\(s\)/);
  assert.match(mismatched[0]!, /ids disagree/);
});

test("a station's own table names the person the cloud has never heard of", async () => {
  // The case the whole path exists for, and the one the diagnostics kept reporting: `get_faces`
  // lists nothing and `get_faces_by_ids` answers 200/10000, because the faces were enrolled on the
  // HomeBase and never uploaded. `person_basic_info` is where those names actually are.
  const roster = new FaceRoster({
    fetch: async () => [],
    resolve: async () => {
      throw new Error('/v3/aiassis/get_faces_by_ids failed (200/10000)');
    },
    stations: async () => [
      { age: 0, name: 'Wilfried', person_id: 1, relation: '1' },
      { age: 0, name: 'Mirjam', person_id: 2, relation: '1' },
    ],
    now: () => 0,
  });

  assert.equal(await roster.nameFor({ ids: [1] }), 'Wilfried');
  assert.equal(await roster.nameFor({ ids: [2] }), 'Mirjam');
  assert.equal(roster.size, 2);
});

test("a station's `stranger<n>` is the station saying it has no name, not a name", async () => {
  // `person_basic_info` auto-assigns those, so taking one would put "stranger3" on the tile as
  // confidently as "Person 1" was. The digits are why the plain `stranger` rule did not cover it.
  const roster = new FaceRoster({
    fetch: async () => [],
    stations: async () => [{ name: 'stranger3', person_id: 3 }],
    now: () => 0,
  });
  assert.equal(await roster.nameFor({ ids: [3] }), 'Person 3');
});

test('the cheap sources are tried first, and the station only when they miss', async () => {
  let stationReads = 0;
  const roster = new FaceRoster({
    fetch: async () => [{ ai_user_id: 1, nick_name: 'Alex' }],
    stations: async () => {
      stationReads += 1;
      return [{ name: 'Wilfried', person_id: 1 }];
    },
    now: () => 0,
  });
  assert.equal(await roster.nameFor({ ids: [1] }), 'Alex');
  assert.equal(stationReads, 0, 'a name in the cloud roster costs no P2P read');
});

test('a detection waits a bounded time on the station, and the read outlives the wait', async () => {
  // A Flow trigger is what is waiting: `tokensFor` is awaited before the card fires. So the wait is
  // bounded and the read is not — the name it arrives at late is cached for the next detection.
  let release: (() => void) | undefined;
  const roster = new FaceRoster({
    fetch: async () => [],
    stations: async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return [{ name: 'Wilfried', person_id: 1 }];
    },
    stationWaitMs: 0,
    now: () => 0,
  });

  assert.equal(await roster.nameFor({ ids: [1] }), 'Person 1', 'the trigger is not held up');
  release?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await roster.nameFor({ ids: [1] }), 'Wilfried', 'and the next detection has it');
});

test('an unfinished station read does not report the id as unnameable', async () => {
  // The line latches for the whole run, so reporting it while the read is still in flight would
  // pin the wrong cause in the log for good.
  const logged: string[] = [];
  let release: (() => void) | undefined;
  const roster = new FaceRoster({
    fetch: async () => [],
    stations: async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return [];
    },
    stationWaitMs: 0,
    log: (...a) => logged.push(a.join(' ')),
    now: () => 0,
  });

  assert.equal(await roster.nameFor({ ids: [1] }), 'Person 1');
  assert.ok(!logged.some((line) => /none for id/.test(line)));
  release?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await roster.nameFor({ ids: [1] }), 'Person 1');
  assert.ok(logged.some((line) => /none for id\(s\) 1/.test(line)));
  assert.ok(logged.some((line) => /stations held 0/.test(line)));
});

test('one round of station reads serves every camera that missed in the same tick', async () => {
  // Four cameras seeing one unknown face must open one round of station sessions between them.
  let reads = 0;
  const roster = new FaceRoster({
    fetch: async () => [],
    stations: async () => {
      reads += 1;
      return [{ name: 'Wilfried', person_id: 1 }];
    },
    now: () => 0,
  });
  const names = await Promise.all([1, 1, 1, 1].map((id) => roster.nameFor({ ids: [id] })));
  assert.deepEqual(names, ['Wilfried', 'Wilfried', 'Wilfried', 'Wilfried']);
  assert.equal(reads, 1);
});

test('a station read that throws leaves the detection intact', async () => {
  const logged: string[] = [];
  const roster = new FaceRoster({
    fetch: async () => [],
    stations: async () => {
      throw new Error('no P2P session');
    },
    log: (...a) => logged.push(a.join(' ')),
    now: () => 0,
  });
  assert.equal(await roster.nameFor({ ids: [5] }), 'Person 5');
  assert.ok(logged.some((line) => /station face roster unavailable/.test(line)));
});

test('a cloud refresh cannot drop a name the station gave', async () => {
  // The two are held apart on purpose: `load()` REPLACES the cloud map on every refresh, and a
  // station name swept away by that would come back as `Person <id>` on the next detection.
  let clock = 0;
  const roster = new FaceRoster({
    fetch: async () => [{ ai_user_id: 9, name: 'Sam' }],
    stations: async () => [{ name: 'Wilfried', person_id: 1 }],
    minRefreshMs: 10,
    now: () => clock,
  });
  assert.equal(await roster.nameFor({ ids: [1] }), 'Wilfried');
  clock = 1_000;
  assert.equal(await roster.nameFor({ ids: [42] }), 'Person 42', 'which refreshes the cloud roster');
  assert.equal(await roster.nameFor({ ids: [1] }), 'Wilfried');
});

test('the stations are the parents attached devices name, and a standalone camera is not one', () => {
  // A standalone unit is its own `stationSn`, and the SDK says a camera session answers -104 to
  // this query — so asking one buys a P2P connect and a timeout for an answer that cannot come.
  assert.deepEqual(
    stationsOf([
      { sn: 'T8114P0000000001', stationSn: 'T8010P0000000000' },
      { sn: 'T8114P0000000002', stationSn: 'T8010P0000000000' },
      { sn: 'T8010P0000000000', stationSn: 'T8010P0000000000' },
      { sn: 'T8423P0000000003', stationSn: 'T8423P0000000003' },
      { sn: 'T8600P0000000004' },
    ]),
    ['T8010P0000000000'],
  );
  assert.deepEqual(stationsOf([]), []);
});

test('a station row needs both an id and a name to count', () => {
  assert.deepEqual([...namesFromStation([{ name: 'Alex', person_id: '7' }])], [[7, 'Alex']]);
  assert.equal(namesFromStation([{ name: 'Alex' }]).size, 0);
  assert.equal(namesFromStation([{ person_id: 7 }]).size, 0);
  assert.equal(namesFromStation([{ name: '   ', person_id: 7 }]).size, 0);
  assert.equal(namesFromStation(undefined).size, 0);
  assert.equal(namesFromStation({ data: [{ name: 'Alex', person_id: 7 }] }).size, 0);
});

test('a detection takes who its push named before it awaits anything', () => {
  // One socket read can hold several pushes of one detection, and each is delivered — replacing what
  // the device holds about who was seen — before the continuation of the event ahead of it runs. An
  // event that reads the holder after an `await` reads a LATER push's answer: a recognised face
  // followed in the same read by a push that names nobody fired no "known person" card and left the
  // Person token blank. So the handler takes the holder first and hands it down, and nothing that
  // runs after an `await` reads the field.
  const code = (file: string) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n');
  const base = code('lib/device-base.ts');
  const handler = base.slice(base.indexOf('async onEufyEvent('), base.indexOf('private recordActivity('));
  const taken = handler.indexOf('const seen = this.seen;');
  assert.ok(taken >= 0, 'onEufyEvent does not take the push identity');
  assert.ok(taken < handler.indexOf('await '), 'the push identity is taken after an await');
  assert.equal(base.match(/this\.seen\b/g)?.length, 2, 'the holder is read somewhere other than at delivery');

  const camera = code('lib/camera-device.ts');
  const override = camera.slice(camera.indexOf('override async onEufyEvent('));
  assert.equal(override.indexOf('await '), override.indexOf('await super.onEufyEvent(event)'), 'the camera awaits first');
});

test('the detected-person condition matches a name, and never an unrecognised person', () => {
  assert.equal(isPerson('Alex', ' alex '), true);
  assert.equal(isPerson('Alex', 'Sam'), false);
  assert.equal(isPerson('', 'Alex'), false);
  assert.equal(isPerson('', ''), false);
  assert.equal(isPerson('', undefined), false);
});

test('the name-contains condition matches part of a name, and never an unrecognised person', () => {
  assert.equal(personContains('Alex glasses', ' alex '), true);
  assert.equal(personContains('Alex', 'ALEX'), true);
  assert.equal(personContains('Alex', 'Alex glasses'), false);
  assert.equal(personContains('', 'Alex'), false);
  assert.equal(personContains('Alex', ' '), false);
  assert.equal(personContains('Alex', undefined), false);
});
