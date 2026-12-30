/**
 * Generate each driver's Flow cards — triggers and actions — from the SDK's own capability modules.
 *
 * Homey declares Flow cards statically, so a card must exist at build time for an event a device may
 * or may not turn out to fire, and for a method a device may or may not turn out to have installed.
 * The names come from `CAPABILITY_MODULES`, scoped to each tile by `TILE_CAPABILITIES`; the copy in
 * front of them is this repo's, in every language the app ships. A card title is a capability name
 * dropped into a sentence, so it is composed from a PATTERN below rather than written out per card.
 * Every string is English here; `expand` puts the manifest's own translations back on the way out.
 *
 *   npx tsx tools/gen-flow.ts           write drivers/<id>/driver.flow.compose.json
 *   npx tsx tools/gen-flow.ts --check   fail if they are stale (CI)
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TILES, type Tile } from '../lib/routing.js';
import {
  ANY_DETECTION_FILTER,
  IMAGE_WAIT_HINT,
  PERSON_TOKEN,
  VALUE_ARG,
  anyDetectionIdFor,
  cardEventsForTile,
  clientActionsFor,
  clientConditionsFor,
  clientTriggersFor,
  eventCardFilter,
  imageTriggerIdsFor,
  hasAnyDetectionCard,
  offeredActions,
  titleFor,
  toggleCapabilitiesForTile,
  triggerIdFor,
  valueCapabilitiesForTile,
} from '../lib/flow.js';
import type { FlowArg, ToggleCard, ValueCard } from '../lib/flow.js';
import { expand, reportUntranslated } from './i18n.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The English sentence each kind of card is built from, with `{name}` where the capability's own
 * title goes and `{value}`/`{state}` where Homey's argument tokens go.
 *
 * A card title is a capability name dropped into a sentence rather than a fixed string, so the
 * sentence is written once here instead of per card. Homey's two markups are load-bearing and are
 * carried through verbatim: `[[arg]]` names an argument (a card whose `titleFormatted` drops one
 * fails `verified`), and `!{{a|b}}` is the inversion a condition card renders as "is" / "is not".
 *
 * Translating happens to the composed sentence, not to the pattern — `expand` looks the whole title
 * up in the manifest on the way out, so "Set Night Vision" keeps whatever a language made of it,
 * including one that puts the verb last.
 */
const PATTERNS = {
  setAction: 'Set {name}',
  setActionFormatted: 'Set {name} to {value}',
  toggleAction: 'Turn {name} on or off',
  toggleActionFormatted: 'Turn {name} {state}',
  toggleCondition: '{name} is !{{on|off}}',
  valueCondition: '{name} !{{is|is not}}',
  valueConditionFormatted: '{name} !{{is|is not}} {value}',
  thresholdCondition: '{name} is !{{above|below}}',
  thresholdConditionFormatted: '{name} is !{{above|below}} {value}',
  valueTrigger: '{name} changed',
  valueTriggerFormatted: '{name} became {value}',
} as const;

type PatternKey = keyof typeof PATTERNS;

/** One card's sentence: the pattern with the capability's title and Homey's argument tokens in it. */
function fill(key: PatternKey, name: string, args: Readonly<Record<string, string>> = {}): { en: string } {
  let text: string = PATTERNS[key].replace('{name}', name);
  for (const [slot, token] of Object.entries(args)) text = text.replace(`{${slot}}`, token);
  return { en: text };
}
const check = process.argv.includes('--check');

interface TriggerCard {
  id: string;
  title: { en: string };
  titleFormatted?: { en: string };
  hint?: { en: string };
  args?: FlowArg[];
  tokens?: { name: string; type: string; title: { en: string }; example?: { en: string } }[];
  /**
   * A narrowing of the card's device argument — the trigger half of {@link ActionCard.$filter}, and
   * stripped from `app.json` by Homey Compose the same way.
   *
   * A detection card carries the detection's own capability, so the card is offered on the devices
   * whose reconcile installed it and nowhere else. See `eventCardFilter` in lib/flow.ts.
   */
  $filter?: string;
}

interface ActionCard {
  id: string;
  title: { en: string };
  titleFormatted?: { en: string };
  hint?: { en: string };
  args?: FlowArg[];
  /**
   * A narrowing of the card's device argument, which Homey Compose merges into the `driver_id` filter
   * it adds itself and then strips from `app.json` along with every other `$` key.
   *
   * This is the only way a statically-declared card can be kept off a device that cannot perform it —
   * a doorbell has no motor, and "Tilt up" sitting in its Flow picker is a promise the app cannot
   * keep. See `CAPABILITY_CARD_FILTER` in lib/flow.ts.
   */
  $filter?: string;
  /** The Homey platforms the card is offered on; absent offers it on every platform the app runs on. */
  platforms?: ('local' | 'cloud')[];
}

interface ConditionCard {
  id: string;
  title: { en: string };
  titleFormatted?: { en: string };
  hint?: { en: string };
  args?: FlowArg[];
  /** A narrowing of the card's device argument, as {@link ActionCard.$filter}. See `ValueCard.filter`. */
  $filter?: string;
}

/**
 * The cards Homey labels as popular, named by their id after the `eufy_<tile>_` prefix, so one entry
 * covers every tile that offers the card.
 *
 * Homey lists a highlighted card first in a device's Flow picker, so the set stays to the moments most
 * Flows start from — a ring, a person, motion, a package, a door, the lock, the guard mode, the alarm —
 * and the actions they most often end in.
 */
const HIGHLIGHTED: ReadonlySet<string> = new Set([
  'doorbell_press',
  'person_detected',
  'known_person_detected',
  'motion',
  'package_delivered',
  'contact_state',
  'lock_state',
  'alarm',
  'arming_mode_changed',
  'arming_armingmode_equals',
  'arming_armingmode_set_value',
  'snapshot',
  'trigger',
]);

/** A tile's cards with Homey's `highlight` flag on the {@link HIGHLIGHTED} ones. */
function highlight<T extends { id: string }>(tile: Tile, cards: T[]): (T & { highlight?: true })[] {
  const prefix = `eufy_${tile}_`;
  return cards.map((card) =>
    HIGHLIGHTED.has(card.id.slice(prefix.length)) ? { ...card, highlight: true as const } : card,
  );
}

/** A driver's whole Flow contribution. A key is omitted rather than written empty. */
interface FlowCards {
  triggers?: TriggerCard[];
  conditions?: ConditionCard[];
  actions?: ActionCard[];
}

/**
 * Tokens a specific trigger carries.
 *
 * Only `personDetected` has one. eufy distinguishes a recognised person (3111) from a stranger
 * (3112) on the wire and the push names who it recognised, but the SDK's semantic event drops that —
 * so the app reads it off the push and resolves the id against the account's face roster. See
 * lib/faces.ts.
 */
const EVENT_TOKENS: Readonly<Record<string, TriggerCard['tokens']>> = {
  personDetected: [
    { name: PERSON_TOKEN, type: 'string', title: { en: 'Person' }, example: { en: 'Alex' } },
  ],
};

/** Hints for the cards that carry a token, since a token needs explaining more than a title does. */
const EVENT_HINTS: Readonly<Record<string, { en: string }>> = {
  personDetected: {
    en:
      'Fires for anybody the camera sees, recognised or not. The Person token is the name of the ' +
      'recognised face, and is empty when the camera did not recognise one — use "A known person ' +
      'was detected" to fire only for an enrolled face, and "An unrecognised person was detected" ' +
      'for only the other kind.',
  },
};

function cardsForTile(tile: Tile): TriggerCard[] {
  const events = cardEventsForTile(tile);
  const cards: TriggerCard[] = events.map((event) => {
    const filter = eventCardFilter(tile, event);
    return {
      id: triggerIdFor(tile, event),
      title: { en: titleFor(event) },
      ...(EVENT_TOKENS[event] ? { tokens: EVENT_TOKENS[event], hint: EVENT_HINTS[event] } : {}),
      ...(filter ? { $filter: filter } : {}),
    };
  });

  // One card that fires for every detection, with the kind as a token — so a detection class the SDK
  // adds later works in existing Flows, and "something happened" needs one card instead of twelve.
  if (hasAnyDetectionCard(tile)) {
    cards.push({
      id: anyDetectionIdFor(tile),
      title: { en: 'Anything was detected' },
      hint: { en: 'Fires for every detection this device reports. The token says which kind.' },
      tokens: [
        { name: 'type', type: 'string', title: { en: 'Detection' }, example: { en: 'personDetected' } },
      ],
      $filter: ANY_DETECTION_FILTER,
    });
  }

  // And the cards this app fires itself, narrowing an event the SDK reports more coarsely than the
  // wire draws it. Their copy lives in lib/flow.ts beside the other hand-written cards, not in the
  // per-event tables above, because there is no event of their own to key it by.
  for (const trigger of clientTriggersFor(tile)) {
    cards.push({
      id: trigger.id,
      title: { en: trigger.title },
      hint: { en: trigger.hint },
      ...(trigger.tokens
        ? {
            tokens: trigger.tokens.map((t) => ({
              name: t.name,
              type: t.type,
              title: { en: t.title },
              ...(t.example ? { example: { en: t.example } } : {}),
            })),
          }
        : {}),
      ...(trigger.filter ? { $filter: trigger.filter } : {}),
    });
  }
  return withImageWait(tile, cards);
}

/**
 * The detection cards with the info hint that points at the Event-image wait setting — see
 * `IMAGE_WAIT_HINT` in lib/flow.ts. A card that already has a hint keeps it, with the line after it.
 */
function withImageWait(tile: Tile, cards: TriggerCard[]): TriggerCard[] {
  const waiting = new Set(imageTriggerIdsFor(tile));
  return cards.map((card) => {
    if (!waiting.has(card.id)) return card;
    const { id, title, hint, ...rest } = card;
    return { id, title, hint: { en: hint ? `${hint.en} ${IMAGE_WAIT_HINT}` : IMAGE_WAIT_HINT }, ...rest };
  });
}

/**
 * The action cards a tile offers.
 *
 * A card's `args` are the SDK's own published arguments for the method, rendered as Homey controls.
 * Homey Compose adds the `device` argument itself, so the list here is the method's arguments only.
 */
function actionsForTile(tile: Tile): ActionCard[] {
  const fromCapabilities: ActionCard[] = offeredActions(tile).map((action) => ({
    id: action.id,
    title: { en: action.title },
    ...(action.titleFormatted ? { titleFormatted: { en: action.titleFormatted } } : {}),
    ...(action.hint ? { hint: { en: action.hint } } : {}),
    // Homey calls a multiselect's options `values` too, with a `title` where a dropdown's carry a `label`.
    ...(action.args.length ? { args: action.args.map(({ options, ...arg }) => (options ? { ...arg, values: options } : arg)) } : {}),
    ...(action.filter ? { $filter: action.filter } : {}),
  }));

  // Operations that are not capabilities, so nothing above can find them.
  const fromClient: ActionCard[] = clientActionsFor(tile).map((action) => ({
    id: action.id,
    title: { en: action.title },
    ...(action.hint ? { hint: { en: action.hint } } : {}),
    ...(action.filter ? { $filter: action.filter } : {}),
    ...(action.platforms ? { platforms: [...action.platforms] } : {}),
  }));

  // One SET card per WRITABLE boolean capability, so every toggle — shown on the tile or not — can be
  // switched from a Flow. An on/off dropdown rather than two cards keeps the surface half the size.
  // A boolean the device only reports has no action; its condition card is over in `conditionsForTile`.
  const fromToggles: ActionCard[] = toggleCapabilitiesForTile(tile)
    .filter((toggle) => toggle.actionId)
    .map((toggle) => toggleActionCard(toggle));

  // And one SET card per writable VALUE — a robot's suction level, a siren's volume, a camera's night
  // vision. Homey generates cards for its own standard capabilities and none for a generated one, so
  // without these the only way to move such a control was to open the device and drag it.
  const fromValues: ActionCard[] = valueCapabilitiesForTile(tile)
    .filter((value) => value.actionId)
    .map((value) => valueActionCard(value));

  return [...fromCapabilities, ...fromClient, ...fromToggles, ...fromValues].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
}

/**
 * The set-action card for one value capability: "Set <name> to [[value]]".
 *
 * A named domain renders as a dropdown of the vendor's own labels, so the card reads "Set Suction to
 * Turbo" rather than "Set Suction to 2"; everything else is a number field carrying whatever bounds
 * the property declares. A value whose ACCEPTED set is per device renders as an autocomplete the
 * device fills in instead — see {@link deviceArg}.
 */
function valueActionCard(value: ValueCard): ActionCard {
  const name = value.title;
  return {
    id: value.actionId!,
    title: fill('setAction', name),
    titleFormatted: fill('setActionFormatted', name, { value: `[[${VALUE_ARG}]]` }),
    // The SETTER's domain where it is narrower than the read's — so every option the card offers is one
    // the device accepts, rather than the full set of values the capability can hold. See
    // `ValueCard.setValues`; the condition and trigger below keep the read's domain.
    args: [value.deviceValues ? deviceArg(value) : valueArg(value, value.setValues ?? value.values)],
    ...(value.filter ? { $filter: value.filter } : {}),
  };
}

/**
 * The argument for a value whose accepted set is a PER-DEVICE fact — a robot's suction levels.
 *
 * An autocomplete rather than a dropdown, because a dropdown's options are baked into the manifest and
 * are then the same for every device in the tile, while an autocomplete is the one argument Homey
 * fills at runtime with the card's own device in hand. The driver supplies the list (see driver-base),
 * so an X10 Omni offers the four levels its own menu has and a robot whose catalog names no range
 * offers the whole scale.
 *
 * The condition and the trigger take the same argument, so all three cards offer one robot's levels.
 */
function deviceArg(value: ValueCard): FlowArg {
  return { name: VALUE_ARG, type: 'autocomplete', title: { en: value.title } };
}

/**
 * One value card's argument: a domain as a dropdown, or a number field with the property's range. A card in
 * another unit than the tile (`ValueCard.per`) says so; the one there is, the snooze, is in seconds.
 */
function valueArg(value: ValueCard, values: ValueCard['values']): FlowArg {
  const title = { en: value.title };
  if (values?.length) {
    return {
      name: VALUE_ARG,
      type: 'dropdown',
      title,
      values: values.map((v) => ({ id: v.id, label: { en: v.label } })),
    };
  }
  return { name: VALUE_ARG, type: 'number', title: value.per ? { en: 'For how long (seconds)' } : title, ...value.range };
}

/** The set-action card for one toggle capability: "Turn <name> [[on/off]]". */
function toggleActionCard(toggle: ToggleCard): ActionCard {
  const name = toggle.title;
  return {
    id: toggle.actionId!,
    title: fill('toggleAction', name),
    titleFormatted: fill('toggleActionFormatted', name, { state: '[[state]]' }),
    args: [
      {
        name: 'state',
        type: 'dropdown',
        title: { en: 'State' },
        values: [
          { id: 'on', label: { en: 'On' } },
          { id: 'off', label: { en: 'Off' } },
        ],
      },
    ],
    // `setToggle` refuses a device without the capability, so the card is offered only where it can run.
    $filter: `capabilities=${toggle.capabilityId}`,
  };
}

/**
 * The condition cards a tile offers — one IS card per writable-boolean capability, one per value with
 * a named domain, and the hand-written questions that read no capability at all.
 *
 * `!{{on|off}}` is Homey's own inversion syntax: the card reads "<name> is on" or "<name> is off" and
 * the run listener answers the plain boolean, with Homey applying the inversion. A value card inverts
 * the verb instead — "Suction is Turbo" / "Suction is not Turbo" — so one card covers both directions
 * around a dropdown of its own domain.
 */
function conditionsForTile(tile: Tile): ConditionCard[] {
  const fromToggles: ConditionCard[] = toggleCapabilitiesForTile(tile).map((toggle) => ({
    id: toggle.conditionId,
    title: fill('toggleCondition', toggle.title),
    ...(toggle.filter ? { $filter: toggle.filter } : {}),
  }));
  const fromValues: ConditionCard[] = valueCapabilitiesForTile(tile)
    .filter((value) => value.conditionId)
    .map((value) => ({
      id: value.conditionId!,
      ...(value.values?.length
        ? {
            title: fill('valueCondition', value.title),
            titleFormatted: fill('valueConditionFormatted', value.title, {
              value: `[[${VALUE_ARG}]]`,
            }),
          }
        : {
            // A number is asked about as a THRESHOLD, not an equality: "error code is above 0",
            // "filter hours is below 10". Equality against a raw reading almost never matches — a
            // cleaned area is not going to be exactly 42 — so a card offering it would be one that
            // looks usable and never fires.
            title: fill('thresholdCondition', value.title),
            titleFormatted: fill('thresholdConditionFormatted', value.title, {
              value: `[[${VALUE_ARG}]]`,
            }),
          }),
      args: [value.deviceValues ? deviceArg(value) : valueArg(value, value.values)],
      ...(value.filter ? { $filter: value.filter } : {}),
    }));
  // And the questions that have no capability behind them at all — see `CLIENT_CONDITIONS`.
  const fromClient: ConditionCard[] = clientConditionsFor(tile).map((condition) => ({
    id: condition.id,
    title: { en: condition.title },
    titleFormatted: { en: condition.titleFormatted },
    hint: { en: condition.hint },
    args: condition.args,
    ...(condition.filter ? { $filter: condition.filter } : {}),
  }));
  return [...fromToggles, ...fromValues, ...fromClient].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The trigger cards a tile offers for its values — "<name> became [[value]]".
 *
 * Only for a value with a named domain, which is the same line the condition card draws: a Flow that
 * waits for a robot to reach `docked` or a dock to report `washing` is asking about a STATE, and a
 * card offering a dropdown of the states is the whole feature. A raw reading moving by one unit is
 * not an event, and a card that fired on every such change would be noise in the timeline.
 */
function valueTriggersForTile(tile: Tile): TriggerCard[] {
  return valueCapabilitiesForTile(tile)
    .filter((value) => value.triggerId)
    .map((value) => ({
      id: value.triggerId!,
      title: fill('valueTrigger', value.title),
      titleFormatted: fill('valueTriggerFormatted', value.title, { value: `[[${VALUE_ARG}]]` }),
      args: [value.deviceValues ? deviceArg(value) : valueArg(value, value.values)],
      ...(value.filter ? { $filter: value.filter } : {}),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

const expected = new Map<string, string>();
for (const tile of TILES) {
  const triggers = highlight(tile, [...cardsForTile(tile), ...valueTriggersForTile(tile)]);
  const conditions = highlight(tile, conditionsForTile(tile));
  const actions = highlight(tile, actionsForTile(tile));
  if (!triggers.length && !conditions.length && !actions.length) continue;
  const cards: FlowCards = {};
  if (triggers.length) cards.triggers = triggers;
  if (conditions.length) cards.conditions = conditions;
  if (actions.length) cards.actions = actions;
  // `expand` puts every language the committed manifest already holds back onto these English-only
  // objects — card titles, event titles, the SDK's own argument labels and the hand-written copy
  // alike. Anything genuinely new stays English, which Homey renders, and `reportUntranslated` names.
  expected.set(tile, `${JSON.stringify(expand(cards), null, 2)}\n`);
}

// After every card is built, so one run names every new string rather than the first one reached.
reportUntranslated();

const fileFor = (tile: string) => join(ROOT, 'drivers', tile, 'driver.flow.compose.json');

if (check) {
  const problems: string[] = [];
  for (const tile of TILES) {
    const file = fileFor(tile);
    const want = expected.get(tile);
    if (!want) {
      if (existsSync(file)) problems.push(`stale: ${tile}`);
      continue;
    }
    if (!existsSync(file)) problems.push(`missing: ${tile}`);
    else if (readFileSync(file, 'utf8') !== want) problems.push(`changed: ${tile}`);
  }
  if (problems.length) {
    console.error('Flow cards are out of date. Run `npm run gen:flow`.\n');
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(`flow cards up to date (${expected.size} drivers)`);
  process.exit(0);
}

for (const tile of TILES) {
  const want = expected.get(tile);
  if (want) writeFileSync(fileFor(tile), want);
  else rmSync(fileFor(tile), { force: true });
}
console.log(`generated flow cards for ${expected.size} drivers`);
for (const [tile, json] of expected) {
  const cards = JSON.parse(json) as FlowCards;
  console.log(
    `  ${tile.padEnd(9)} ${cards.triggers?.length ?? 0} triggers, ` +
      `${cards.conditions?.length ?? 0} conditions, ${cards.actions?.length ?? 0} actions`,
  );
}
