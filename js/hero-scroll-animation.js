/**
 * GOWSI MAKEOVER — SCROLL-CONTROLLED FOUNDER HERO ANIMATION
 * 196-frame sequence with Canvas Chroma Key (green-screen removal + despill),
 * progressive background preloading, ImageBitmap/offscreen caching,
 * and GSAP ScrollTrigger scrubbing + pinning.
 */

(function initHeroFounderScrollAnimation() {
  'use strict';

  const TOTAL_FRAMES = 196;
  const FRAME_WIDTH = 1280;
  const FRAME_HEIGHT = 720;
  const FRAME_DIR = 'makeup-jpg-frames';

  const heroSection = document.getElementById('home');
  const stage = document.getElementById('heroCharacterStage');
  const canvas = document.getElementById('heroCharacterCanvas');
  const fallbackImg = document.getElementById('heroCanvasFallback');
  const loaderEl = document.getElementById('heroCanvasLoader');

  if (!heroSection || !stage || !canvas) return;

  const ctx = canvas.getContext('2d', { alpha: true, desynchronized: true });
  if (!ctx) {
    showFallback();
    return;
  }

  const prefersReducedMotion =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const isMobile = () => window.innerWidth <= 768;

  // Choose processing resolution matched to device class & memory
  function getProcessDimensions() {
    const mobile = isMobile();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const devMem = navigator.deviceMemory || 8;
    if (mobile) {
      return { w: 768, h: 432 };
    }
    if (dpr > 1.25 && devMem >= 6) {
      return { w: 1120, h: 630 };
    }
    return { w: 960, h: 540 };
  }

  let procSize = getProcessDimensions();

  // Reusable offscreen processing canvas
  const procCanvas = document.createElement('canvas');
  procCanvas.width = procSize.w;
  procCanvas.height = procSize.h;
  const procCtx = procCanvas.getContext('2d', { willReadFrequently: true });

  // Reusable byte masks & BFS queue for edge-only feathering & despill
  let bgMask = new Uint8Array(procSize.w * procSize.h);
  let edgeMask = new Uint8Array(procSize.w * procSize.h);
  let bfsQueue = new Int32Array(procSize.w * procSize.h);

  // Ordered frame storage (index 0 -> ezgif-frame-001.jpg ... index 195 -> ezgif-frame-196.jpg)
  const rawImages = new Array(TOTAL_FRAMES).fill(null);
  const imageStates = new Array(TOTAL_FRAMES).fill('idle'); // 'idle' | 'loading' | 'loaded' | 'error'

  // Keyed frame cache (Map preserves insertion order for lightweight LRU eviction on mobile)
  const keyedCache = new Map();
  const MAX_KEYED_CACHE = isMobile() ? 110 : TOTAL_FRAMES;

  let desiredFrame = 0;
  let lastDrawnFrame = -1;
  let rafId = null;
  let scrollTriggerInstance = null;
  let tweenInstance = null;
  let isDestroyed = false;
  let failedCount = 0;

  // Build exact numerical frame URL: ezgif-frame-001.jpg .. ezgif-frame-196.jpg
  function getFrameUrl(index) {
    const frameNum = String(index + 1).padStart(3, '0');
    return `${FRAME_DIR}/ezgif-frame-${frameNum}.jpg`;
  }

  function showFallback() {
    if (loaderEl) loaderEl.classList.add('is-hidden');
    if (canvas) canvas.style.display = 'none';
    if (fallbackImg) fallbackImg.classList.add('is-visible');
  }

  function hideLoader() {
    if (loaderEl) loaderEl.classList.add('is-hidden');
    canvas.classList.add('is-ready');
  }

  // Size display canvas backing store cleanly with DPR while preserving 16:9 ratio
  function resizeDisplayCanvas() {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
      lastDrawnFrame = -1;
      scheduleRender(desiredFrame);
    }
  }

  /**
   * Studio Chroma Key V2 (Edge Flood-Fill + Enclosed Arm-Gap + Edge Feather + Despill)
   * - Seeds 4-connected BFS flood-fill from image borders (gd >= 22 && g >= 58)
   *   so the outer green screen & shadowed corners are removed cleanly without
   *   ever keying enclosed mirror glass reflections.
   * - Clears enclosed arm-waist gaps above waist (y < 0.71 * h) where B >= R or strong GD.
   * - Feathers & despills a 3px perimeter band for clean hair/blazer edges,
   *   and neutralizes green floor bounce inside the reflective mirror.
   */
  function chromaKeyImage(img) {
    const w = procSize.w;
    const h = procSize.h;

    procCtx.clearRect(0, 0, w, h);
    procCtx.drawImage(img, 0, 0, w, h);

    const imgData = procCtx.getImageData(0, 0, w, h);
    const data = imgData.data;
    const totalPixels = w * h;

    if (bgMask.length !== totalPixels) {
      bgMask = new Uint8Array(totalPixels);
      edgeMask = new Uint8Array(totalPixels);
      bfsQueue = new Int32Array(totalPixels);
    } else {
      bgMask.fill(0);
      edgeMask.fill(0);
    }

    let qHead = 0;
    let qTail = 0;

    const trySeed = (p) => {
      if (bgMask[p] !== 0) return;
      const i = p << 2;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const maxRB = r > b ? r : b;
      const gd = g - maxRB;
      if (gd >= 22 && g >= 58 && gd > g * 0.22) {
        bgMask[p] = 1;
        bfsQueue[qTail++] = p;
      }
    };

    // Seed top & bottom borders
    const lastRow = (h - 1) * w;
    for (let x = 0; x < w; x++) {
      trySeed(x);
      trySeed(lastRow + x);
    }
    // Seed left & right borders
    for (let y = 1; y < h - 1; y++) {
      const rowOffset = y * w;
      trySeed(rowOffset);
      trySeed(rowOffset + w - 1);
    }

    // 4-connected BFS flood-fill from image borders
    while (qHead < qTail) {
      const p = bfsQueue[qHead++];
      const x = p % w;
      const y = (p - x) / w;

      if (x > 0) trySeed(p - 1);
      if (x + 1 < w) trySeed(p + 1);
      if (y > 0) trySeed(p - w);
      if (y + 1 < h) trySeed(p + w);
    }

    // Enclosed arm-waist gaps above waist (y < 0.71 * h)
    const armGapY = Math.floor(h * 0.71);
    for (let y = 0; y < armGapY; y++) {
      const rowOffset = y * w;
      for (let x = 0; x < w; x++) {
        const p = rowOffset + x;
        if (bgMask[p] !== 0) continue;
        const i = p << 2;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const maxRB = r > b ? r : b;
        const gd = g - maxRB;
        if (gd >= 24 && g >= 66 && (b >= r || gd >= 42)) {
          bgMask[p] = 1;
        }
      }
    }

    // 3px horizontal dilation into edgeMask
    for (let y = 0; y < h; y++) {
      const rowOffset = y * w;
      for (let x = 0; x < w; x++) {
        const p = rowOffset + x;
        if (bgMask[p] === 1) {
          edgeMask[p] = 1;
          continue;
        }
        const xStart = x > 3 ? x - 3 : 0;
        const xEnd = x + 3 < w ? x + 3 : w - 1;
        for (let nx = xStart; nx <= xEnd; nx++) {
          if (bgMask[rowOffset + nx] === 1) {
            edgeMask[p] = 1;
            break;
          }
        }
      }
    }

    // Final alpha + feather + despill pass
    for (let y = 0; y < h; y++) {
      const yStart = y > 3 ? y - 3 : 0;
      const yEnd = y + 3 < h ? y + 3 : h - 1;
      const rowOffset = y * w;

      for (let x = 0; x < w; x++) {
        const p = rowOffset + x;
        const i = p << 2;

        if (bgMask[p] === 1) {
          data[i + 3] = 0;
          continue;
        }

        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const maxRB = r > b ? r : b;
        const gd = g - maxRB;

        let nearBg = edgeMask[p] === 1;
        if (!nearBg) {
          for (let ny = yStart; ny <= yEnd; ny++) {
            if (edgeMask[ny * w + x] === 1) {
              nearBg = true;
              break;
            }
          }
        }

        if (nearBg) {
          if (gd > 8 && g >= 40) {
            const t = Math.min(1, Math.max(0, (gd - 8) / 14));
            const smooth = t * t * (3 - 2 * t);
            data[i + 3] = Math.round(255 * (1 - smooth));
          }
          if (g > maxRB) {
            data[i + 1] = maxRB;
          }
        } else if (gd > 6 && g > 48) {
          // Neutralize green bounce on interior (mirror glass & blazer shoulders)
          data[i + 1] = maxRB + Math.round(gd * 0.12);
        }
      }
    }

    procCtx.putImageData(imgData, 0, 0);

    const outCanvas = document.createElement('canvas');
    outCanvas.width = w;
    outCanvas.height = h;
    const outCtx = outCanvas.getContext('2d');
    outCtx.drawImage(procCanvas, 0, 0);
    return outCanvas;
  }

  function cacheKeyedFrame(index, keyedCanvas) {
    if (keyedCache.has(index)) {
      keyedCache.delete(index);
    } else if (keyedCache.size >= MAX_KEYED_CACHE) {
      // Evict oldest entry farthest from desiredFrame
      for (const oldKey of keyedCache.keys()) {
        if (Math.abs(oldKey - desiredFrame) > 10) {
          keyedCache.delete(oldKey);
          break;
        }
      }
      if (keyedCache.size >= MAX_KEYED_CACHE) {
        const firstKey = keyedCache.keys().next().value;
        if (firstKey !== undefined) keyedCache.delete(firstKey);
      }
    }
    keyedCache.set(index, keyedCanvas);
  }

  function getOrKeyFrame(index) {
    if (keyedCache.has(index)) {
      // Touch LRU order
      const cached = keyedCache.get(index);
      keyedCache.delete(index);
      keyedCache.set(index, cached);
      return cached;
    }

    const img = rawImages[index];
    if (!img || imageStates[index] !== 'loaded') return null;

    const keyed = chromaKeyImage(img);
    cacheKeyedFrame(index, keyed);
    return keyed;
  }

  // Find nearest ready frame so rapid scrubbing never shows a blank/flickering frame
  function findNearestReadyFrame(targetIndex) {
    if (imageStates[targetIndex] === 'loaded') return targetIndex;
    for (let offset = 1; offset < TOTAL_FRAMES; offset++) {
      const prev = targetIndex - offset;
      if (prev >= 0 && imageStates[prev] === 'loaded') return prev;
      const next = targetIndex + offset;
      if (next < TOTAL_FRAMES && imageStates[next] === 'loaded') return next;
    }
    return -1;
  }

  function drawFrame(index) {
    const readyIdx = findNearestReadyFrame(index);
    if (readyIdx === -1) return;
    if (readyIdx === lastDrawnFrame && index === desiredFrame) return;

    const keyedCanvas = getOrKeyFrame(readyIdx);
    if (!keyedCanvas) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(keyedCanvas, 0, 0, canvas.width, canvas.height);
    lastDrawnFrame = readyIdx;
    hideLoader();
  }

  function scheduleRender(targetIndex) {
    const clamped = Math.max(0, Math.min(TOTAL_FRAMES - 1, targetIndex));
    desiredFrame = clamped;

    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      if (!isDestroyed) {
        drawFrame(desiredFrame);
      }
    });
  }

  // Load a single image by numerical index
  function loadSingleFrame(index) {
    return new Promise((resolve) => {
      if (isDestroyed || imageStates[index] === 'loaded' || imageStates[index] === 'loading') {
        resolve();
        return;
      }

      imageStates[index] = 'loading';
      const img = new Image();
      img.decoding = 'async';

      img.onload = () => {
        if (isDestroyed) return resolve();
        rawImages[index] = img;
        imageStates[index] = 'loaded';

        // Render immediately if this is frame 0 or the currently requested frame
        if (index === 0 && lastDrawnFrame === -1) {
          scheduleRender(0);
        } else if (index === desiredFrame && lastDrawnFrame !== desiredFrame) {
          scheduleRender(desiredFrame);
        }
        resolve();
      };

      img.onerror = () => {
        imageStates[index] = 'error';
        failedCount++;
        if (index === 0 && failedCount > 10) {
          showFallback();
        }
        resolve();
      };

      img.src = getFrameUrl(index);
    });
  }

  // Build smart priority queue:
  // 1) Frame 0..24 in order (immediate smooth scroll start)
  // 2) Stride-4 keyframes across 25..195 (rapid scrubbing coverage)
  // 3) All remaining frames in exact numerical order
  function buildLoadOrder() {
    const order = [];
    const seen = new Set();
    const push = (idx) => {
      if (idx >= 0 && idx < TOTAL_FRAMES && !seen.has(idx)) {
        seen.add(idx);
        order.push(idx);
      }
    };

    for (let i = 1; i <= 24; i++) push(i);
    for (let i = 28; i < TOTAL_FRAMES; i += 4) push(i);
    for (let i = 1; i < TOTAL_FRAMES; i++) push(i);

    return order;
  }

  // Background idle pre-keyer so desktop/mobile scroll hits warm cache
  function startBackgroundPrekeying() {
    let cursor = 1;
    const ric = window.requestIdleCallback || ((cb) => setTimeout(() => cb({ timeRemaining: () => 8 }), 32));

    function step(deadline) {
      if (isDestroyed) return;
      let processedInSlice = 0;
      const maxPerSlice = isMobile() ? 1 : 2;

      while (cursor < TOTAL_FRAMES && processedInSlice < maxPerSlice && deadline.timeRemaining() > 3) {
        const state = imageStates[cursor];
        if (state === 'idle' || state === 'loading') {
          // Wait briefly for sequential download batch to catch up
          break;
        }
        const idx = cursor++;
        if (state === 'loaded' && !keyedCache.has(idx)) {
          if (keyedCache.size < MAX_KEYED_CACHE || Math.abs(idx - desiredFrame) <= 45) {
            getOrKeyFrame(idx);
            processedInSlice++;
          }
        }
      }

      if (cursor < TOTAL_FRAMES) {
        if (imageStates[cursor] === 'loading' || imageStates[cursor] === 'idle') {
          setTimeout(() => ric(step), 60);
        } else {
          ric(step);
        }
      }
    }

    ric(step);
  }

  async function preloadAllFrames() {
    // Load Frame 1 (index 0) first for instant transparent hero render
    await loadSingleFrame(0);
    if (imageStates[0] === 'error') {
      // Try a few early frames before giving up
      await loadSingleFrame(1);
      if (imageStates[1] === 'error') {
        showFallback();
        return;
      }
    }

    if (prefersReducedMotion) return;

    // Begin idle pre-keying in parallel while batches download
    startBackgroundPrekeying();

    const queue = buildLoadOrder();
    const concurrency = isMobile() ? 4 : 8;
    let qPos = 0;

    async function worker() {
      while (!isDestroyed && qPos < queue.length) {
        const nextIdx = queue[qPos++];
        await loadSingleFrame(nextIdx);
      }
    }

    const workers = [];
    for (let w = 0; w < concurrency; w++) {
      workers.push(worker());
    }

    await Promise.all(workers);

    if (failedCount >= TOTAL_FRAMES) {
      showFallback();
    }
  }

  function getScrollDistance() {
    if (isMobile()) {
      return Math.max(750, Math.round(window.innerHeight * 0.95));
    }
    return Math.max(950, Math.round(window.innerHeight * 1.15));
  }

  function initScrollControl() {
    if (prefersReducedMotion) {
      // Static first frame for reduced motion preference
      scheduleRender(0);
      return;
    }

    if (typeof window.gsap !== 'undefined' && typeof window.ScrollTrigger !== 'undefined') {
      window.gsap.registerPlugin(window.ScrollTrigger);

      const playhead = { frame: 0 };

      tweenInstance = window.gsap.to(playhead, {
        frame: TOTAL_FRAMES - 1,
        ease: 'none',
        scrollTrigger: {
          trigger: heroSection,
          start: 'top top',
          end: () => `+=${getScrollDistance()}`,
          pin: true,
          pinSpacing: true,
          scrub: 0.15,
          anticipatePin: 1,
          invalidateOnRefresh: true,
          onUpdate: () => {
            const nextFrame = Math.round(playhead.frame);
            scheduleRender(nextFrame);
          }
        }
      });

      scrollTriggerInstance = tweenInstance.scrollTrigger;
    } else {
      // Graceful fallback if GSAP CDN is blocked/offline
      const onNativeScroll = () => {
        const maxDist = getScrollDistance();
        const progress = Math.min(1, Math.max(0, window.scrollY / maxDist));
        const nextFrame = Math.round(progress * (TOTAL_FRAMES - 1));
        scheduleRender(nextFrame);
      };
      window.addEventListener('scroll', onNativeScroll, { passive: true });
    }
  }

  // Handle window resize & orientation change cleanly
  let resizeTimer = null;
  function handleResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (isDestroyed) return;
      resizeDisplayCanvas();
      if (scrollTriggerInstance) {
        window.ScrollTrigger.refresh();
      }
    }, 150);
  }

  window.addEventListener('resize', handleResize, { passive: true });

  let ro = null;
  if (typeof window.ResizeObserver !== 'undefined') {
    ro = new window.ResizeObserver(() => {
      if (!isDestroyed) resizeDisplayCanvas();
    });
    ro.observe(canvas);
  }

  // Clean up on page unload
  window.addEventListener('pagehide', () => {
    isDestroyed = true;
    if (rafId !== null) cancelAnimationFrame(rafId);
    window.removeEventListener('resize', handleResize);
    if (ro) ro.disconnect();
    if (scrollTriggerInstance) scrollTriggerInstance.kill();
    if (tweenInstance) tweenInstance.kill();
    keyedCache.clear();
  });

  // Boot
  resizeDisplayCanvas();
  initScrollControl();
  preloadAllFrames();
})();
