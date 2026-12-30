/**
 * One question for script and stylesheet alike: is this a phone? The second half
 * is a phone held sideways. Keep it the same as the @media lines in styles.css.
 */
export const PHONE = '(max-width: 820px), (max-height: 500px) and (pointer: coarse)';

export const isPhone = () => window.matchMedia(PHONE).matches;

/** Calls back when the page turns into a phone page or back, for example on rotation, while `node` is shown. */
export function onPhoneChange(node, act) {
  const query = window.matchMedia(PHONE);
  if (!query.addEventListener) return;
  query.addEventListener('change', function changed() {
    if (node.isConnected) act();
    else query.removeEventListener('change', changed);
  });
}
