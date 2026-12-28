import type { FixturePage } from './types';

const PERIOD = /^(\d{2}\.\d{2}\.\d{4})\s*-\s*(\d{2}\.\d{2}\.\d{4})$/;

/** `DD.MM.YYYY` → `YYYY-MM-DD`. */
const isoDate = (dmy: string): string => dmy.split('.').reverse().join('-');

/** `YYYY-MM-DD..YYYY-MM-DD` from the `DD.MM.YYYY - DD.MM.YYYY` header line. */
export function periodOf(pages: FixturePage[]): string {
  for (const item of pages[0]?.items ?? []) {
    const [, from, to] = PERIOD.exec(item.s.trim()) ?? [];
    if (from && to) return `${isoDate(from)}..${isoDate(to)}`;
  }
  throw new Error('statement period not found');
}
