import { MOTION, animateSurface, motionPreference, stopMotion } from '../core/navigation.js';

const lensPhases = [0, .12, .18, .3, .44, .54, .66, .72, .84, .9, 1];
const effects = new WeakMap();

// Keep travel on the marker and pressure on its face. A scale on the marker
// itself would also scale the translation on the last tab and the desktop rail.
export function createGlassSlider(className) {
  const marker = document.createElement('span');
  marker.className = className;
  marker.setAttribute('aria-hidden', 'true');
  const face = document.createElement('span');
  face.className = 'glass-lens';
  marker.append(face);
  return marker;
}

// Measure against the shared offset parent so page transforms leave the lens aligned.
export function moveGlassSlider(marker, active, destination, pulse = null) {
  const effect = effects.get(marker) || {travel: null, pulse: null};
  effects.set(marker, effect);

  if (!active || !marker.parentElement?.getClientRects().length) {
    stopMotion(marker);
    stopMotion(effect.pulse);
    effect.pulse = null;
    marker.style.opacity = '0';
    marker.dataset.target = '';
    delete marker.dataset.traveling;
    return;
  }

  const inset = 2;
  const width = Math.max(0, active.offsetWidth - inset * 2);
  const height = Math.max(0, active.offsetHeight - inset * 2);
  const x = active.offsetLeft - marker.offsetLeft + inset;
  const y = active.offsetTop - marker.offsetTop + inset;
  marker.style.bottom = 'auto';
  const target = [x, y, width, height].join(':');
  const destinationId = String(destination);
  const changesTab = marker.dataset.destination !== destinationId;
  marker.dataset.destination = destinationId;
  if (marker.dataset.target === target && marker.style.opacity === '1') {
    if (changesTab) {
      stopMotion(effect.pulse);
      effect.pulse = null;
    }
    return;
  }

  const visible = marker.style.opacity === '1';
  const previous = getComputedStyle(marker);
  const previousTransform = previous.transform;
  const previousWidth = parseFloat(previous.width);
  const previousHeight = parseFloat(previous.height);
  const previousOpacity = Number(previous.opacity);
  stopMotion(marker);
  marker.style.transition = 'none';
  marker.style.opacity = '1';
  marker.style.height = height + 'px';
  marker.style.width = width + 'px';
  // Wide filters gain at most six pixels on each side.
  marker.style.setProperty('--lift-x', String(1 + Math.min(.13, 10 / width)));
  marker.style.setProperty('--drag-x', String(1 + Math.min(.18, 12 / width)));
  marker.style.transform = 'translate(' + x + 'px,' + y + 'px)';
  marker.dataset.target = target;
  if (!visible || motionPreference.matches || previousTransform === 'none' ||
      typeof DOMMatrixReadOnly !== 'function' || !(width && height && previousWidth && previousHeight)) {
    delete marker.dataset.traveling;
    return;
  }

  // Sample the position and shape a user sees when a second tap interrupts the lens.
  const matrix = new DOMMatrixReadOnly(previousTransform);
  const startX = matrix.m41 + (previousWidth - width) / 2;
  const startY = matrix.m42 + (previousHeight - height) / 2;
  const dx = x - startX;
  const dy = y - startY;
  const startScaleX = matrix.m11 * previousWidth / width;
  const startScaleY = matrix.m22 * previousHeight / height;
  const horizontal = Math.abs(dx) >= Math.abs(dy);
  const stretchX = horizontal ? Math.min(.21, Math.abs(dx) * .32 / width, 18 / width) : 0;
  const stretchY = horizontal ? -.07 : Math.min(.18, Math.abs(dy) * .32 / height);
  const frames = lensPhases.map(offset => {
    const time = Math.min(1, offset / .86);
    const distance = 1 - (1 - time) ** 2 * (1 + 1.45 * time);
    const wave = changesTab && offset < .9 ? Math.sin(Math.PI * offset / .9) : 0;
    const arrival = changesTab && offset > .55 && offset < 1 ? .085 * Math.sin(Math.PI * (offset - .55) / .45) ** 2 : 0;
    // Blend out the sampled shape before applying the full new stretch.
    const shapeTime = Math.min(1, offset / .24);
    const shape = shapeTime * shapeTime * (3 - 2 * shapeTime);
    const scaleX = startScaleX * (1 - shape) + (1 + stretchX * wave + arrival) * shape;
    const scaleY = startScaleY * (1 - shape) + (1 + stretchY * wave + arrival) * shape;
    const opacity = 1 - Math.max((1 - previousOpacity) * (1 - distance), .24 * wave);
    return {offset, opacity, transform: `translate(${startX + dx * distance}px,${startY + dy * distance}px) scale(${scaleX},${scaleY})`};
  });
  const animation = animateSurface(marker, frames, {duration: MOTION.lens, easing: 'linear'});
  if (animation) {
    effect.travel = animation;
    if (changesTab) marker.dataset.traveling = 'true';
    const settle = () => {
      if (effect.travel !== animation) return;
      effect.travel = null;
      delete marker.dataset.traveling;
    };
    animation.finished.then(settle, settle);
  }
  if (changesTab) {
    stopMotion(effect.pulse);
    effect.pulse = pulse;
    animateSurface(pulse, [
      {transform: 'scale(1)', offset: 0},
      {transform: 'scale(1.13)', offset: .55},
      {transform: 'scale(1.06)', offset: .76},
      {transform: 'scale(1)', offset: 1},
    ], {duration: MOTION.lens, easing: 'linear'});
  }
}
