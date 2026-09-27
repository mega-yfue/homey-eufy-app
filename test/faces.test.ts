import { test } from 'vitest';
import assert from 'node:assert/strict';
import { FaceRoster, namesFromRoster, personClaimFrom } from '../lib/faces.js';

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

test('the push names the person under whichever of the three keys the camera fills in', () => {
  // Which one a camera uses is not established, so all three are read. `f` then `nick_name` is what
  // one shipping integration on this SDK takes; `person_name` is what another client takes.
  assert.deepEqual(personClaimFrom({ f: 'Alex' }), { ids: [], name: 'Alex' });
  assert.deepEqual(personClaimFrom({ nick_name: 'Alex' }), { ids: [], name: 'Alex' });
  assert.deepEqual(personClaimFrom({ person_name: 'Alex' }), { ids: [], name: 'Alex' });
  // Order matters only where a push fills in more than one.
  assert.deepEqual(personClaimFrom({ f: 'Alex', person_name: 'Sam' }), { ids: [], name: 'Alex' });
});

test('the camera’s own name and the account holder’s are not the person', () => {
  // The distinction NAME_FIELDS cannot draw: at the top of a push, `name`/`device_name`/`n` are the
  // CAMERA and `user_name` is the account, while inside a face record those same keys are the
  // person's. Reading the general list here would put "Front Door" in the Person token.
  assert.equal(personClaimFrom({ name: 'Front Door', device_name: 'Front Door', n: 'Front Door' }), undefined);
  assert.equal(personClaimFrom({ user_name: 'someone@example.com' }), undefined);
});

test('a placeholder label is not a name, wherever it comes from', () => {
  for (const label of ['Someone', 'stranger', 'Unknown', 'unknown person', 'person']) {
    assert.equal(personClaimFrom({ f: label }), undefined, label);
    assert.equal(personClaimFrom({ nick_name: label }), undefined, label);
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
