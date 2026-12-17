import type { FoodUnit } from '@aperture/shared';

// Fuel's number formats: cal with a thousands comma, grams whole.
export const fmtCal = (n: number) => Math.round(n).toLocaleString('en-US');
export const fmtG = (n: number) => `${Math.round(n)} g`;
export const unitWord = (u: FoodUnit | null) =>
  u === 'serving' ? 'servings' : u === 'piece' ? 'pieces' : u;
// A field's text as a number; blank is null.
export const num = (s: string) => (s.trim() === '' ? null : Number(s));
