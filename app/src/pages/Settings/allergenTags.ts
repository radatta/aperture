// A typed, comma-separated list of allergen tags.
export const tagsOf = (s: string) => [
  ...new Set(
    s
      .split(',')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean),
  ),
];
