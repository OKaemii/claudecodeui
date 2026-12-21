const FOLLOWED_KEY = 'followed-handovers';

/**
 * Whether this device should move on from a chat that handed over. True the first time only, so the old chat can
 * still be opened and read afterwards.
 */
export function followsOnce(sessionId: string): boolean {
  try {
    const followed = JSON.parse(localStorage.getItem(FOLLOWED_KEY) ?? '[]') as string[];
    if (followed.includes(sessionId)) return false;
    localStorage.setItem(FOLLOWED_KEY, JSON.stringify([...followed, sessionId].slice(-200)));
  } catch {
    // No storage: follow every time rather than never.
  }
  return true;
}
