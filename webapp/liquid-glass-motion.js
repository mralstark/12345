(() => {
  if (document.querySelector('link[href="/lab/experiment.css"]')) return;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const easeOut = 'cubic-bezier(.22,.74,.24,1)';
  let searchFlight;
  let closePostMenu;

  function animate(element, frames, options) {
    if (reducedMotion.matches || typeof element.animate !== 'function') return;
    return element.animate(frames, {easing: easeOut, ...options});
  }

  function search(toggle, field, open, update) {
    const before = searchFlight?.element.isConnected
      ? searchFlight.element.getBoundingClientRect()
      : (open ? toggle : field).getBoundingClientRect();
    searchFlight?.cancel();
    update();
    if (reducedMotion.matches || !before.width || !toggle.animate) return;

    const destination = open ? field : toggle;
    const after = destination.getBoundingClientRect();
    if (!after.width) return;
    const glass = document.createElement('span');
    glass.className = 'motion-search-flight';
    glass.setAttribute('aria-hidden', 'true');
    Object.assign(glass.style, {
      left: after.left + 'px', top: after.top + 'px',
      width: after.width + 'px', height: after.height + 'px'
    });
    document.body.append(glass);
    const delta = after.width / before.width;
    const animation = animate(glass, [
      {transform: 'translate(' + (before.left - after.left) + 'px,' + (before.top - after.top) + 'px) scale(' + 1 / delta + ',' + before.height / after.height + ')',
        borderRadius: (before.height * delta / 2) + 'px / ' + after.height / 2 + 'px'},
      {transform: 'none', borderRadius: after.height / 2 + 'px', opacity: .14}
    ], {duration: open ? 240 : 180});
    const reveal = animate(destination, [
      {opacity: 0}, {opacity: 0, offset: .58}, {opacity: 1}
    ], {duration: open ? 240 : 180});
    const flight = {
      element: glass,
      cancel() { animation.cancel(); reveal.cancel(); cleanup(); }
    };
    function cleanup() {
      glass.remove();
      if (searchFlight === flight) searchFlight = undefined;
    }
    searchFlight = flight;
    animation.finished.then(cleanup, cleanup);
  }

  function results(posts) {
    for (const post of posts.slice(0, 6)) {
      animate(post, [{opacity:.6, translate:'0 4px'}, {opacity:1, translate:'none'}], {duration:160});
    }
  }

  function enterArticle(root) {
    animate(root, [{translate:'min(25vw, 104px) 0', opacity:.75}, {translate:'none',opacity:1}], {duration:280});
  }

  function leaveArticle(root) {
    if (reducedMotion.matches || !root.animate) return;
    const ghost = root.cloneNode(true);
    ghost.classList.add('motion-article-ghost');
    ghost.inert = true;
    ghost.setAttribute('aria-hidden', 'true');
    ghost.removeAttribute('role');
    ghost.removeAttribute('aria-modal');
    ghost.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
    const current = getComputedStyle(root);
    const from = {translate:current.translate, opacity:current.opacity};
    document.body.append(ghost);
    const scroller = root.querySelector('.article-scroll');
    if (scroller) ghost.querySelector('.article-scroll').scrollTop = scroller.scrollTop;
    const flight = animate(ghost, [from, {translate:'min(25vw, 104px) 0', opacity:0}], {duration:190, easing:'ease-in'});
    flight.finished.then(() => ghost.remove(), () => ghost.remove());
  }

  function postMenu(anchor, actions) {
    if (anchor.getAttribute('aria-expanded') === 'true') {
      closePostMenu?.(true);
      return;
    }
    closePostMenu?.();
    const pocket = document.createElement('div');
    const events = new AbortController();
    const options = {signal: events.signal};
    pocket.className = 'motion-post-menu';
    pocket.id = 'motionPostMenu';
    pocket.setAttribute('role', 'group');
    pocket.setAttribute('aria-label', 'Действия с публикацией');

    for (const {label, run} of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', () => { close(true); run(); }, options);
      pocket.append(button);
    }
    document.body.append(pocket);
    const buttonRect = anchor.getBoundingClientRect();
    const panel = pocket.getBoundingClientRect();
    const left = Math.max(12, Math.min(innerWidth - panel.width - 12, buttonRect.right - panel.width));
    const roomBelow = innerHeight - buttonRect.bottom >= panel.height + 12;
    const top = roomBelow ? buttonRect.bottom + 5 : Math.max(8, buttonRect.top - panel.height - 5);
    Object.assign(pocket.style, {
      left:left + 'px', top:top + 'px',
      transformOrigin:(buttonRect.left + buttonRect.width / 2 - left) + 'px ' + (roomBelow ? '0%' : '100%')
    });
    anchor.setAttribute('aria-controls', pocket.id);
    anchor.setAttribute('aria-expanded', 'true');
    pocket.firstElementChild.focus({preventScroll:true});
    const small = {transform:'translateY(' + (roomBelow ? -7 : 7) + 'px) scale(.84)', opacity:0};
    let flight = animate(pocket, [small, {transform:'none',opacity:1}], {duration:185});
    function close(refocus = false, immediate = false) {
      if (closePostMenu === close) closePostMenu = undefined;
      events.abort();
      pocket.removeAttribute('id');
      pocket.inert = true;
      anchor.setAttribute('aria-expanded', 'false');
      anchor.removeAttribute('aria-controls');
      if (refocus && anchor.isConnected) anchor.focus({preventScroll:true});
      const style = getComputedStyle(pocket);
      const current = {opacity:style.opacity, transform:style.transform};
      flight?.cancel();
      flight = immediate ? undefined : animate(pocket, [current, small], {duration:145,easing:'ease-in'});
      if (flight) flight.finished.then(() => pocket.remove(), () => pocket.remove());
      else pocket.remove();
    }
    closePostMenu = close;
    document.addEventListener('pointerdown', event => {
      if (!pocket.contains(event.target) && !anchor.contains(event.target)) close();
    }, options);
    document.addEventListener('focusin', event => {
      if (!pocket.contains(event.target) && !anchor.contains(event.target)) close();
    }, options);
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') {event.preventDefault(); close(true);}
    }, options);
    window.addEventListener('scroll', () => close(false, true), {...options, passive:true});
    window.addEventListener('resize', () => close(false, true), options);
  }

  window.CabinetGlassMotion = {search, results, enterArticle, leaveArticle, postMenu};
})();
