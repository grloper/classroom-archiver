/**
 * The phone's Back button. A page that opens over another one (a class over the
 * list of classes, a file over a class) is a layer: Back closes the top layer
 * instead of leaving the archive. Layers share one address, so no route changes.
 */
const layers = [];

const depthNow = () => window.history?.state?.layer || 0;

/** Called once, when the app starts. A reload closes every layer, so the address must not remember one. */
export function listenForBack() {
  if (depthNow()) window.history.replaceState(null, '');
  window.addEventListener('popstate', onPop);
}

function onPop() {
  const target = depthNow();
  while (layers.length > target) layers.pop()();
  // Forward leads to a layer that is closed for good, so step back off it.
  if (target > layers.length) window.history.go(layers.length - target);
}

/** Opens a layer. `onClose` runs once, whichever way it is closed. Returns the function that closes it. */
export function openLayer(onClose) {
  if (!window.history?.pushState) return onClose;
  layers.push(onClose);
  window.history.pushState({ layer: layers.length }, '');
  return () => {
    const at = layers.indexOf(onClose);
    if (at === -1) return;
    const above = layers.length - at;
    while (layers.length > at) layers.pop()();
    window.history.go(-above);
  };
}

/** Another page takes over, and it has an address of its own: nothing to step back from. */
export function dropLayers() {
  while (layers.length) layers.pop()();
}
