import { readFileSync } from 'node:fs';

const english = JSON.parse(readFileSync('locales/en.json', 'utf8')) as Record<string, Record<string, string>>;

/** `homey.__` for a spec: the English of a `section.key`, or the key itself where `en.json` has none. */
export function __(key: string): string {
  const [section, name] = key.split('.') as [string, string];
  return english[section]?.[name] ?? key;
}
