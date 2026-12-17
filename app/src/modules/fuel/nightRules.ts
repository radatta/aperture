import { FUEL_PARTIAL_BELOW_CAL, RITUAL_TIMES, beforeDayStart } from '@aperture/shared';
import type { FuelStatus } from '@aperture/shared';

// The day's status in words, once: the night card's pill, the Fuel page's label, later the day list. Below minimum is for a
// finished day only, so Home's card, always today's, never shows it.
export const STATUS_LABEL: Record<FuelStatus, string> = {
  hit: 'On target',
  close: 'Close',
  under: 'Under',
  below: 'Below minimum',
  partial: 'Partial day',
};

// The ask shows on today's night card only while the partial flag is unset, the day is under the partial
// line, and it is past the night nudge's time: before dinner it would show most evenings. Past midnight, before
// the day start, it is still that app day's night.
export const showPartialAsk = (v: {
  today: boolean;
  partialFlag: boolean | null;
  totalCal: number;
  hhmm: string; // now, in the user's zone
  dayStartHour: number;
}): boolean =>
  v.today &&
  v.partialFlag === null &&
  v.totalCal < FUEL_PARTIAL_BELOW_CAL &&
  (v.hhmm >= RITUAL_TIMES.ritualNight || beforeDayStart(v.hhmm, v.dayStartHour));
