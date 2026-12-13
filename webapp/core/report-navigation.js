// Back navigation is available before the optional report renderer has loaded.
import { goSection, renderTab, renderTabs, state, tabsConfig } from '../app.js';
import { requestNavigation, screenScopeKey } from './navigation.js';

const reportViews = new Map();
let reportOrigin = null, returnToCell = null, returnToJournal = null;

function clearReportJournal() { returnToJournal = null; }
function clearReportCell() { returnToCell = null; }

function rememberReportOrigin(tab, cell = null, journal = null) {
  reportOrigin = {scope:screenScopeKey(), tab, cell, journal};
  returnToCell = null;
  returnToJournal = null;
}
function openContextReport(criteria, cell, journal) {
  requestNavigation(() => {
    rememberReportOrigin(state.tab, cell, journal);
    const scope = screenScopeKey();
    reportViews.set(scope, {...reportViews.get(scope), ...criteria});
    state.tab = 'reports'; renderTabs(); renderTab();
  });
}
function reportDestination() {
  const home = state.cabinetMode === 'own' ? 'analytics' : 'dashboard';
  const origin = reportOrigin?.scope === screenScopeKey() ? reportOrigin : null;
  if (origin?.tab === 'funding' && state.me.funding_enabled && !state.me.cell) return origin;
  return origin && tabsConfig().some(item => item.id === origin.tab) ? origin : {tab:home};
}
function backFromReport() {
  const destination = reportDestination(), scope = screenScopeKey();
  if (destination.cell) returnToCell = {...destination.cell, scope};
  if (destination.journal) returnToJournal = {...destination.journal, scope};
  reportOrigin = null;
  goSection(destination.tab);
}

export {
  backFromReport, clearReportCell, clearReportJournal, openContextReport,
  rememberReportOrigin, reportDestination, reportViews, returnToCell, returnToJournal
};
