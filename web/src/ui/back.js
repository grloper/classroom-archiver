/**
 * The phone's Back button. A page that opens over another one (a class over the
 * list of classes, a file over a class) is a layer: Back closes the top layer
 * instead of leaving the archive. Layers share one address, so no route changes.
 */
const layers = [];
let here = ''; // The address the layers belong to.

const depthNow = () => window.history?.state?.layer || 0;

/** Called once, when the app starts. */
export function listenForBack() {
  window.addEventListener('popstate', onPop);
  here = location.hash;
  // A reload closed every layer, so step back to the page that they were on.
  if (depthNow()) window.history.go(-depthNow());
}

function onPop() {
  const target = depthNow();
  const moved = location.hash !== here;
  here = location.hash;
  while (layers.length > target) layers.pop()({ byBack: !moved && layers.length === target });
  if (target <= layers.length) return;
  // This step belonged to a layer that is closed for good. On another page it is an ordinary page
  // from now on (the app may be asking whether to leave); on this page, step back off it.
  if (moved) window.history.replaceState(null, '');
  else window.history.go(layers.length - target);
}

/**
 * Opens a layer. `onClose` runs once, whichever way it is closed; `byBack` tells
 * it that one press of Back was spent on it. `under` puts it below the layers
 * that are already open. Returns the function that closes it.
 */
export function openLayer(onClose, { under = false } = {}) {
  if (!window.history?.pushState) return () => onClose({ byBack: false });
  if (under) layers.unshift(onClose);
  else layers.push(onClose);
  window.history.pushState({ layer: layers.length }, '');
  return () => {
    const at = layers.indexOf(onClose);
    if (at === -1) return;
    const above = layers.length - at;
    while (layers.length > at) layers.pop()({ byBack: false });
    window.history.go(-above);
  };
}

/** Another page takes over, and it has an address of its own: nothing to step back from. */
export function dropLayers() {
  while (layers.length) layers.pop()({ byBack: false });
}
