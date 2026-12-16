// The app's one way onto the new version, called only from a tap on the bar. An object, so a test can spy on it:
// jsdom's own `location.reload` can't be replaced.
export const page = { reload: (): void => window.location.reload() };
