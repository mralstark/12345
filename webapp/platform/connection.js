// A failed read can be resumed once online. Only the current section's
// explicit read retry is eligible. Never replay a form, upload or RSVP.
const status = document.createElement('div');
status.className = 'connection-status';
status.setAttribute('role','status');
status.textContent = 'Нет связи. Проверьте подключение к интернету.';
status.hidden = true;
document.getElementById('view')?.before(status);
let reconnect = false;
function connectionChanged() {
  const offline = navigator.onLine === false;
  status.hidden = !offline;
  if (offline) { reconnect = true; return; }
  if (!reconnect || document.hidden) return;
  reconnect = false;
  const retry = document.querySelector('#view :is(#retrySection,#bootRetry)[data-network-retry]');
  if (retry && !retry.closest('[inert]') && !document.querySelector('#modal')) retry.click();
}
connectionChanged();
window.addEventListener('offline', connectionChanged);
window.addEventListener('online', connectionChanged);
document.addEventListener('visibilitychange', connectionChanged);

// Warm only the same release's static module after a navigation intent.
// Do not fetch any account data speculatively.
const modules = new Map([
  ['character','academy'], ['academyManage','management'], ['members','management'],
  ['tasks','tasks'], ['myEvents','events'], ['events','events'], ['analytics','reports'],
  ['reports','reports'], ['regions','regions'], ['applications','regions'], ['finance','finance'],
  ['dashboard','management'], ['universities','management'], ['documents','documents'], ['shop','shop']
]);
const warmed = new Set();
function prepare({target}) {
  if (navigator.onLine === false || navigator.connection?.saveData || document.hidden) return;
  const section = target.closest?.('[data-tab],[data-more],[data-section-go]')?.dataset;
  if (!section) return;
  const name = modules.get(section.tab || section.more || section.sectionGo);
  if (!name || warmed.has(name)) return;
  const link = document.createElement('link');
  if (!link.relList.supports?.('modulepreload')) return;
  link.rel = 'modulepreload';
  link.href = new URL('../features/' + name + '.js', import.meta.url).href;
  link.onerror = () => { warmed.delete(name); link.remove(); };
  warmed.add(name);
  document.head.append(link);
}
document.addEventListener('pointerdown', prepare, {passive:true});
document.addEventListener('focusin', prepare);
