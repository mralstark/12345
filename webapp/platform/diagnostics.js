// No beacon, identifiers or raw error details. At most one first-view
// measurement and one runtime fault per document, on ordinary reads only.
let firstView = 0;
let problem = '';
let reported = false;
let visibleStart = !document.hidden;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) visibleStart = false;
});
window.addEventListener('cabinet:view-ready', () => {
  if (!visibleStart || document.hidden) return;
  firstView = Math.min(60000, Math.max(100, Math.round(performance.now() / 100) * 100));
}, {once:true});
function fault(kind) {
  if (!reported && !problem) problem = kind;
}
window.addEventListener('error', () => fault('runtime'));
window.addEventListener('unhandledrejection', () => fault('promise'));

export function takeSignal() {
  if (!problem && !firstView) return '';
  const signal = firstView + '/' + (problem || 'ok');
  if (problem) reported = true;
  firstView = 0;
  problem = '';
  return signal;
}
