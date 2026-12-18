/**
 * Who this tab is acting as.
 *
 * Normally that is the signed-in user in localStorage. When an admin opens a
 * member's account it is the member, held in sessionStorage so that only this
 * tab changes: the admin's other tabs stay the admin's, and closing this one
 * ends it. Changes made meanwhile are saved as the member's.
 */
export interface SessionUser {
  id: string;
  name: string;
  email: string;
  role: string;
}

const USER_KEY = 'kaps_user';
const VIEW_KEY = 'kaps_view_as';
const TOKEN_KEY = 'kaps_session';

/**
 * The token login returned, which proves to the server who is signed in. Every
 * request carries it. Always the person who signed in, never a member being
 * viewed.
 */
export const sessionToken = (): string => localStorage.getItem(TOKEN_KEY) || '';
export const saveSessionToken = (token: string) => localStorage.setItem(TOKEN_KEY, token);
export const clearSessionToken = () => localStorage.removeItem(TOKEN_KEY);

/** The header carrying the token. Left out when there is none. */
export function sessionHeaders(): Record<string, string> {
  const token = sessionToken();
  return token ? { 'x-kaps-session': token } : {};
}

const ENDED = 'kaps-session-ended';

/**
 * The server refused `token`. Signs this tab out, unless a newer token has
 * replaced it since the request was sent (they signed in again, or changed
 * their password).
 */
export function endSession(token: string) {
  if (token !== sessionToken()) return;
  clearSessionToken();
  window.dispatchEvent(new Event(ENDED));
}

/** Run `handler` when the server ends the session. Returns an unsubscribe function. */
export function onSessionEnded(handler: () => void) {
  window.addEventListener(ENDED, handler);
  return () => window.removeEventListener(ENDED, handler);
}

function read(storage: Storage, key: string): any {
  try { return JSON.parse(storage.getItem(key) || 'null'); } catch { return null; }
}

/** The account that signed in, whoever is being viewed. */
export const signedInUser = (): SessionUser | null => read(localStorage, USER_KEY);

/** The member being viewed, or null. Void once the admin who opened it signs out. */
export function viewedMember(): SessionUser | null {
  const view = read(sessionStorage, VIEW_KEY);
  if (!view?.member) return null;
  const admin = signedInUser();
  return admin?.role === 'admin' && admin.id === view.adminId ? view.member : null;
}

export const isViewingMember = () => viewedMember() !== null;

/** Whose screens to show: the viewed member if there is one. */
export const currentUser = (): SessionUser | null => viewedMember() || signedInUser();

export function startViewing(member: SessionUser, adminId: string) {
  sessionStorage.setItem(VIEW_KEY, JSON.stringify({ member, adminId }));
}

export const stopViewing = () => sessionStorage.removeItem(VIEW_KEY);
