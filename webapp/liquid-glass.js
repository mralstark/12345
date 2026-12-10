(() => {
  if (document.querySelector('link[href="/lab/experiment.css"]')) return;

  const body = document.body;
  const view = document.getElementById('view');
  const topbar = document.querySelector('.topbar');
  const tabs = document.getElementById('tabs');
  const transparency = matchMedia('(prefers-reduced-transparency: reduce)');
  const contrast = matchMedia('(prefers-contrast: more)');
  const forced = matchMedia('(forced-colors: active)');
  const previewTransparency = body.hasAttribute('data-chat-preview') &&
    new URLSearchParams(location.search).get('glass') === 'full';
  const surfaces = new Map();
  const maps = new Map();
  const svgNS = 'http://www.w3.org/2000/svg';
  const canRefract = /Chrome|Chromium|Edg\//.test(navigator.userAgent) &&
    !/iPhone|iPad|iPod/.test(navigator.userAgent) &&
    Boolean(window.IntersectionObserver && window.ResizeObserver);
  let sequence = 0;
  let frame = 0;
  let scrollTimer;
  let selectedTab;
  let tabMotion;

  function svg(tag, attributes = {}) {
    const node = document.createElementNS(svgNS, tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    return node;
  }

  // Encode the outward normal of a rounded rectangle in red and green.
  // Only the rim refracts, leaving the face flat behind text.
  function displacementMap(width, height, radius) {
    const key = [width, height, radius].join(':');
    if (maps.has(key)) return maps.get(key);
    const scale = Math.min(1, 384 / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    const pixels = context.createImageData(canvas.width, canvas.height);
    const rim = Math.min(12, radius);
    for (let y = 0; y < canvas.height; y++) {
      const dy = (y + .5) * height / canvas.height - height / 2;
      const qy = Math.abs(dy) - (height / 2 - radius);
      for (let x = 0; x < canvas.width; x++) {
        const dx = (x + .5) * width / canvas.width - width / 2;
        const qx = Math.abs(dx) - (width / 2 - radius);
        const cornerX = Math.max(qx, 0), cornerY = Math.max(qy, 0);
        const corner = Math.hypot(cornerX, cornerY);
        const distance = radius - corner - Math.min(Math.max(qx, qy), 0);
        const weight = Math.max(0, Math.min(1, 1 - distance / rim)) ** 2;
        const normalX = corner ? cornerX / corner : Number(qx > qy);
        const normalY = corner ? cornerY / corner : Number(qy >= qx);
        const offset = (y * canvas.width + x) * 4;
        pixels.data[offset] = 128 + 126 * Math.sign(dx) * normalX * weight;
        pixels.data[offset + 1] = 128 + 126 * Math.sign(dy) * normalY * weight;
        pixels.data[offset + 3] = 255;
      }
    }
    context.putImageData(pixels, 0, 0);
    const map = canvas.toDataURL();
    maps.set(key, map);
    if (maps.size > 32) maps.delete(maps.keys().next().value);
    return map;
  }

  function buildFilter(id, chromatic) {
    const filter = svg('filter', {id, 'color-interpolation-filters':'sRGB', filterUnits:'userSpaceOnUse', x:0, y:0});
    const image = svg('feImage', {result:'map', preserveAspectRatio:'none'});
    filter.append(image);
    for (let channel = 0; channel < (chromatic ? 3 : 1); channel++) {
      filter.append(svg('feDisplacementMap', {
        in:'SourceGraphic', in2:'map', xChannelSelector:'R', yChannelSelector:'G',
        scale:chromatic ? 28 - 2 * channel : 24, result:'displaced' + channel
      }));
      if (chromatic) {
        const values = Array(20).fill(0);
        values[5 * channel + channel] = values[18] = 1;
        filter.append(svg('feColorMatrix', {in:'displaced' + channel, type:'matrix', values:values.join(' '), result:'channel' + channel}));
      }
    }
    if (chromatic) {
      filter.append(
        svg('feBlend', {in:'channel0', in2:'channel1', mode:'screen', result:'mixed'}),
        svg('feBlend', {in:'mixed', in2:'channel2', mode:'screen'})
      );
    }
    return {filter, image};
  }

  function mountSurface(element, refract) {
    element.classList.add('glass-target');
    if (!refract) {
      element.classList.add('chromatic-fallback');
      return {
        refract, ensureLayer() {},
        destroy() { element.classList.remove('glass-target', 'chromatic-fallback'); }
      };
    }

    const style = getComputedStyle(element);
    const {position, zIndex} = element.style;
    if (style.position === 'static') element.style.position = 'relative';
    if (style.zIndex === 'auto') element.style.zIndex = '0';
    const layer = document.createElement('span');
    layer.className = 'chromatic-layer';
    layer.setAttribute('aria-hidden', 'true');
    layer.dataset.renderer = 'svg';
    layer.dataset.active = 'false';
    element.prepend(layer);

    const id = 'cabinet-glass-' + ++sequence;
    const full = buildFilter(id, true);
    const fast = buildFilter(id + '-fast', false);
    layer.style.setProperty('--chromatic-filter', 'url("#' + id + '")');
    layer.style.setProperty('--chromatic-fast', 'url("#' + id + '-fast")');
    const filters = svg('svg', {'aria-hidden':'true', width:0, height:0});
    filters.classList.add('chromatic-defs');
    const defs = svg('defs');
    defs.append(full.filter, fast.filter);
    filters.append(defs);
    body.append(filters);

    let visible = false;
    let previousSize;
    function updateMap() {
      if (!visible) return;
      const width = element.offsetWidth, height = element.offsetHeight;
      if (!width || !height) return;
      const radius = Math.max(1, Math.min(parseFloat(getComputedStyle(element).borderRadius) || 24, width / 2, height / 2));
      const size = [width, height, radius].join(':');
      if (size === previousSize) return;
      previousSize = size;
      try {
        const map = displacementMap(width, height, radius);
        for (const {filter, image} of [full, fast]) {
          for (const node of [filter, image]) {
            node.setAttribute('width', width);
            node.setAttribute('height', height);
          }
          image.setAttribute('href', map);
        }
      } catch {
        element.classList.add('chromatic-fallback');
      }
    }
    const resize = new ResizeObserver(updateMap);
    const intersection = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) updateMap();
      layer.dataset.active = String(visible);
    }, {rootMargin:'100px'});
    resize.observe(element);
    intersection.observe(element);
    return {
      refract,
      ensureLayer() {
        if (layer.parentNode !== element) element.prepend(layer);
      },
      destroy() {
        resize.disconnect();
        intersection.disconnect();
        layer.remove();
        filters.remove();
        element.classList.remove('glass-target', 'chromatic-fallback');
        element.style.position = position;
        element.style.zIndex = zIndex;
      }
    };
  }

  function styleSearchFields() {
    for (const field of view.querySelectorAll('.academy-search,.tasks-search,#feedSearchBox > .field')) {
      const input = field.querySelector('input[type="search"]');
      if (!input) continue;
      let clear = field.querySelector('.glass-search-clear');
      if (!clear) {
        clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'glass-search-clear';
        clear.setAttribute('aria-label', 'Очистить поиск');
        clear.textContent = '×';
        clear.onclick = () => {
          input.value = '';
          input.focus();
          input.dispatchEvent(new Event('input', {bubbles:true}));
        };
        field.append(clear);
      }
      clear.toggleAttribute('hidden', !input.value);
    }
  }

  function apply() {
    frame = 0;
    const enabled = !forced.matches;
    const opaque = !enabled || contrast.matches || (transparency.matches && !previewTransparency);
    body.setAttribute('data-liquid-glass', '');
    body.dataset.glassOpaque = String(opaque);
    const refract = canRefract && !opaque && !document.documentElement.classList.contains('lightweight-glass');
    const candidates = enabled ? [...document.querySelectorAll(
      '.topbar:not(.topbar--empty), #view :is(.post,.card,.profile-top,.btn,.academy-search,.tasks-search,#feedSearchBox > .field)'
    )].filter(element => element.offsetWidth && element.offsetHeight) : [];
    // Keep both panes mounted when the mobile layout hides one of them.
    if (enabled) candidates.push(...view.querySelectorAll(
      '.chat-sidebar,.chat-thread'
    ));
    const wanted = new Set(candidates.filter(element =>
      !candidates.some(parent => parent !== element && parent.contains(element))));
    for (const [element, surface] of surfaces) {
      if (!wanted.has(element) || surface.refract !== refract) {
        surface.destroy();
        surfaces.delete(element);
      }
    }
    for (const element of wanted) {
      if (surfaces.has(element)) surfaces.get(element).ensureLayer();
      else surfaces.set(element, mountSurface(element, refract));
    }
    styleSearchFields();
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(apply);
  }

  const observer = new MutationObserver(records => {
    if (records.some(record => record.type === 'attributes' ||
      [...record.addedNodes, ...record.removedNodes].some(node =>
        node.nodeType === 1 && !node.matches('.chromatic-layer,.glass-search-clear,svg')))) schedule();
  });
  for (const element of [view, topbar]) {
    observer.observe(element, {childList:true, subtree:true, attributes:true, attributeFilter:['hidden']});
  }
  view.addEventListener('input', event => {
    const clear = event.target.closest('.field')?.querySelector('.glass-search-clear');
    if (clear) clear.toggleAttribute('hidden', !event.target.value);
  });

  function rollTabLens() {
    const active = tabs.querySelector('.tab--active');
    const next = active && (active.dataset.tab || active.id);
    const changed = selectedTab && next && selectedTab !== next;
    selectedTab = next;
    if (!changed || forced.matches) return;

    const marker = tabs.querySelector('.tabs__marker');
    const animation = marker?.getAnimations?.().find(({effect}) => effect?.target === marker);
    const effect = animation?.effect;
    const frames = effect?.getKeyframes();
    if (frames?.length !== 2 || !frames.every(frame => frame.transform && frame.width)) return;

    const [start, end] = frames.map(({transform, width}) => {
      const matrix = new DOMMatrixReadOnly(transform === 'none' ? undefined : transform);
      const size = parseFloat(width);
      return {x: matrix.m41 + size / 2, y: matrix.m42, width:size, scaleY:matrix.d};
    });
    const dx = end.x - start.x, dy = end.y - start.y;
    const distance = Math.hypot(dx, dy);
    if (distance < 4) return;
    const horizontal = Math.abs(dx) >= Math.abs(dy);
    const bulge = Math.min(end.width * .21, distance * .32, 18);

    function rollingFrame(offset, progress, stretch, easing) {
      const x = start.x + dx * progress, y = start.y + dy * progress;
      const base = start.width + (end.width - start.width) * progress;
      const width = horizontal ? Math.max(base, end.width + bulge * stretch) : base;
      const scaleY = horizontal ? 1 - .08 * stretch : Math.max(start.scaleY + (1 - start.scaleY) * progress, 1 + .18 * stretch);
      return {offset, easing, width:width + 'px', transform:`translate(${x - width / 2}px,${y}px) scaleY(${scaleY})`};
    }
    effect.setKeyframes([
      {...frames[0], offset:0, easing:'ease-out'},
      rollingFrame(.18, .18, .72, 'linear'),
      rollingFrame(.44, .6, 1, 'ease-out'),
      rollingFrame(.72, .94, .46, 'ease-out'),
      {...frames[1], offset:1}
    ]);
    effect.updateTiming({duration:350, easing:'linear'});
    tabMotion = animation;
    marker.removeAttribute('data-glass-landed');
    marker.setAttribute('data-glass-traveling', '');
    function settle(landed) {
      if (tabMotion !== animation) return;
      tabMotion = undefined;
      marker.removeAttribute('data-glass-traveling');
      marker.toggleAttribute('data-glass-landed', landed);
    }
    animation.finished.then(() => settle(true), () => settle(false));
  }

  new MutationObserver(rollTabLens).observe(tabs, {
    childList:true, subtree:true, attributes:true, attributeFilter:['data-target']
  });
  for (const media of [transparency, contrast, forced]) {
    if (media.addEventListener) media.addEventListener('change', schedule);
    else media.addListener(schedule);
  }
  window.addEventListener('scroll', () => {
    body.classList.add('glass-scrolling');
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => body.classList.remove('glass-scrolling'), 160);
  }, {passive:true});
  schedule();
})();
