import { test } from 'vitest';
import assert from 'node:assert/strict';
import { FaceRoster, namesFromRoster, personClaimFrom } from '../lib/faces.js';

test('a push that names nobody makes no claim', () => {
  assert.equal(personClaimFrom(undefined), undefined);
  assert.equal(personClaimFrom({}), undefined);
  assert.equal(personClaimFrom({ device_sn: 'T8000P0000000000', event_type: 3101 }), undefined);
});

test('an id is read from whichever field the device populated', () => {
  assert.deepEqual(personClaimFrom({ person_id: 12 }), { ids: [12] });
  assert.deepEqual(personClaimFrom({ face_id: 7 }), { ids: [7] });
  assert.deepEqual(personClaimFrom({ face_ids: [3, 4] }), { ids: [3, 4] });
  assert.deepEqual(personClaimFrom({ ai_faces: [{ face_id: 9, confidence: 0.8 }] }), { ids: [9] });
  // A string holding a number is an id, not a name.
  assert.deepEqual(personClaimFrom({ person: '12' }), { ids: [12] });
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
  assert.equal(logged.length, 1);
});
