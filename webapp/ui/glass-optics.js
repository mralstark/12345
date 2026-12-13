// One small displacement map shared by the dock and standalone controls.
// Only the backdrop is refracted. Text, icons and the moving pill stay sharp.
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
  // Neutral in the centre. Sample up to 7 CSS pixels inward at the edges.
  const axis = Array.from({length: size}, (_, i) => {
    const position = 2 * i / (size - 1) - 1;
    return 127.5 * (1 - position ** 7);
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
}

try { prepareGlass(); } catch (_) { /* Privacy-restricted WebViews keep native blur. */ }
