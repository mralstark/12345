import {api} from './http.js';
import {STALE_RENDER} from './navigation.js';

// The event and purchase pickers need the entire allowed set, but only
// names and ids. Do not mix pages if the user moved to a different scope.
export async function memberOptions(regionId, current, purchases = false) {
  const params = new URLSearchParams({region_id:regionId, view:'options', limit:250});
  if (purchases) params.set('new_purchases','true');
  const items = new Map();
  let count;
  while (true) {
    const page = await api('/members?' + params);
    if (!current()) throw STALE_RENDER;
    count = page.new_purchases;
    for (const row of page.items) items.set(row.id, row);
    if (!page.next_after) break;
    if (page.next_after === params.get('after')) throw new Error('Обновите список участников');
    params.set('after',page.next_after);
  }
  const names = new Intl.Collator('ru');
  return {
    items:[...items.values()].sort((a,b) => names.compare(a.full_name,b.full_name) || a.id-b.id),
    new_purchases:count,
  };
}
