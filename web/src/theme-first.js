// Runs before the first paint, so that a saved theme does not flash.
try {
  const saved = localStorage.getItem('ca-theme');
  if (saved === 'light' || saved === 'dark') document.documentElement.setAttribute('data-theme', saved);
} catch {
  // Storage is switched off; the system's theme it is.
}
