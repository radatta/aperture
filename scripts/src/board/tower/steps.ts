// The phases a step plan covers, in order (the page's track up to the PR); time in the others counts to no step.
export const STEP_PHASES = ['plan', 'build', 'gate', 'review', 'local', 'dev', 'pr'] as const;
export type StepPhase = (typeof STEP_PHASES)[number];
export const isStepPhase = (p: unknown): p is StepPhase =>
  (STEP_PHASES as readonly unknown[]).includes(p);
