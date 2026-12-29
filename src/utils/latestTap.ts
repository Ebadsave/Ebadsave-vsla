// When a button has to read the database before opening a screen, only the
// most recently tapped button is allowed to open its screen.
let latest = 0;

export function startTap(): () => boolean {
  const id = ++latest;
  return () => id === latest;
}
