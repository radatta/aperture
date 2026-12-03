// Fuel's number formats: cal with a thousands comma, grams whole.
export const fmtCal = (n: number) => Math.round(n).toLocaleString('en-US');
export const fmtG = (n: number) => `${Math.round(n)} g`;
