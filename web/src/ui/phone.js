/**
 * One question for script and stylesheet alike: is this a phone? The second half
 * is a phone held sideways. Keep it the same as the @media lines in styles.css.
 */
export const PHONE = '(max-width: 820px), (max-height: 500px) and (pointer: coarse)';

export const isPhone = () => window.matchMedia(PHONE).matches;

let query = null;
let latest = null; // Only the newest page is on screen; older ones, and their files, may be forgotten.

/** Calls back when the page turns into a phone page or back, for example on rotation, while `node` is shown. */
export function onPhoneChange(node, act) {
  latest = () => { if (node.isConnected) act(); };
  if (query) return;
  query = window.matchMedia(PHONE);
  query.addEventListener?.('change', () => latest());
}
