import { isUUID } from 'class-validator';

/**
 * A uuid[] literal: knex would expand a bound array into one placeholder
 * per value. It is passed as a bound parameter, and every element is checked
 * to be a uuid (or null) here, so nothing else can reach the literal.
 */
export function uuids(ids: (string | null)[]): string {
  for (const id of ids) {
    if (id !== null && !isUUID(id)) throw new Error(`Not a uuid: ${id}`);
  }
  return `{${ids.map((id) => id ?? 'NULL').join(',')}}`;
}
