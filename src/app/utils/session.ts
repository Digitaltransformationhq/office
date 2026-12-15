/**
 * Who this tab is acting as.
 *
 * Normally that is the signed-in user in localStorage. When an admin opens a
 * member's account it is the member, held in sessionStorage so that only this
 * tab changes: the admin's other tabs stay the admin's, and closing this one
 * ends it. While it lasts the app is view-only (see fetchAPI in services/api).
 */
export interface SessionUser {
  id: string;
  name: string;
  email: string;
  role: string;
}

const USER_KEY = 'kaps_user';
const VIEW_KEY = 'kaps_view_as';

/** Fired when a change is refused because a member's account is being viewed. */
export const VIEW_ONLY_EVENT = 'kaps-view-only-blocked';
export const VIEW_ONLY_MESSAGE = 'View only: nothing was saved. Return to admin to make changes.';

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

export const isViewOnly = () => viewedMember() !== null;

/** Whose screens to show: the viewed member if there is one. */
export const currentUser = (): SessionUser | null => viewedMember() || signedInUser();

export function startViewing(member: SessionUser, adminId: string) {
  sessionStorage.setItem(VIEW_KEY, JSON.stringify({ member, adminId }));
}

export const stopViewing = () => sessionStorage.removeItem(VIEW_KEY);

/** Refuse a change, and let the banner say so even if the screen does not. */
export function refuseViewOnly() {
  window.dispatchEvent(new Event(VIEW_ONLY_EVENT));
  return { success: false, code: 'VIEW_ONLY', error: VIEW_ONLY_MESSAGE, message: VIEW_ONLY_MESSAGE };
}
