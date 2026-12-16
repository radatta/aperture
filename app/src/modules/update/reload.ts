// The app's one way onto the new version, called only from a tap on the bar. Its own module so tests can watch it:
// jsdom's `location.reload` can't be replaced.
export const reloadPage = (): void => window.location.reload();
