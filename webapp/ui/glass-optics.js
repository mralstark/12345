// Generate two static normal maps at startup. No canvas reads or filter
// updates are needed while a finger moves the lens.
function prepareGlass() {
  const filter = document.getElementById('glass-bend');
  if (!filter || !window.SVGFEDisplacementMapElement ||
      !CSS.supports('backdrop-filter', 'blur(5px) url("#glass-bend")') ||
      document.documentElement.classList.contains('lightweight-glass')) return;

  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) return;
  const normals = context.createImageData(size, size);
  // Concentrate the bend near the perimeter. The centre stays optically flat.
  const axis = Array.from({length: size}, (_, i) => {
    const position = 2 * i / (size - 1) - 1;
    return 127.5 * (1 - position ** 5);
  });
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const offset = (y * size + x) * 4;
      normals.data[offset] = axis[x];
      normals.data[offset + 1] = axis[y];
      normals.data[offset + 3] = 255;
    }
  }
  context.putImageData(normals, 0, 0);
  // An empty feImage can start a request for the document before it has a URL.
  const map = document.createElementNS(filter.namespaceURI, 'feImage');
  map.setAttribute('href', canvas.toDataURL());
  map.setAttribute('width', '100%');
  map.setAttribute('height', '100%');
  map.setAttribute('preserveAspectRatio', 'none');
  map.setAttribute('result', 'normal');
  filter.prepend(map);
  document.documentElement.style.setProperty('--glass-bend', 'url("#glass-bend")');
  // Magnify the middle of the pressed lens and taper the displacement to
  // zero around the rim. Use the actual lens bounds, not the SVG viewport.
  const press = document.getElementById('glass-press');
  if (press) {
    for (let y = 0; y < size; y++) {
      const v = 2 * y / (size - 1) - 1;
      for (let x = 0; x < size; x++) {
        const u = 2 * x / (size - 1) - 1;
        // A domed centre with curved shoulders. Smoothly flatten the
        // displacement at the rim to avoid pulling in rectangular corners.
        const depth = (1 - u * u) * (1 - v * v);
        const weight = depth * (2 - depth);
        const index = (y * size + x) * 4;
        normals.data[index] = 127.5 - 166 * u * weight;
        normals.data[index + 1] = 127.5 - 139 * v * weight;
      }
    }
    context.putImageData(normals, 0, 0);
    const refraction = map.cloneNode();
    refraction.setAttribute('href', canvas.toDataURL());
    refraction.setAttribute('width', '1');
    refraction.setAttribute('height', '1');
    press.prepend(refraction);
    document.documentElement.style.setProperty('--glass-press', 'url("#glass-press")');
  }
  // Preserve the texture in shadows but compress highlights under floating text.
  document.documentElement.style.setProperty('--glass-tone', 'url("#glass-tone")');
}

try { prepareGlass(); } catch (_) { /* Privacy-restricted WebViews keep native blur. */ }
