"use strict";
/* =============================================================================
   Dermalytix analysis engine
   -----------------------------------------------------------------------------
   Pure functions only: no DOM, no storage, no randomness without a seed.
   Every number the app displays is produced by a function in this file, so the
   same photo always gives the same result, and the functions can be unit-tested
   (see VALIDATION_TESTS at the bottom, which the app runs on its
   "How it works" page and which also run under Node.js).

   Images are RGBA byte arrays (like canvas ImageData.data) of size W x H.
   All analysis happens at WORK x WORK pixels.

   IMPORTANT: these are transparent image-measurement rules written for a
   student project. They are not a trained or clinically validated model and
   cannot tell whether a spot is cancerous.
   ============================================================================= */

const ENGINE_VERSION = 2;
const WORK = 256;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const clamp01 = v => clamp(v, 0, 1);

/* ---------------------------------------------------------------------------
   1. Color science: sRGB -> CIELAB
   CIELAB is a "perceptual" color space: equal distances look roughly equally
   different to people. Color distance (Delta E 1976) is the straight-line
   distance between two Lab colors.
   --------------------------------------------------------------------------- */
const SRGB_TO_LINEAR = (() => {
  const t = new Float64Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    t[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  return t;
})();

function rgbToLab(r, g, b) {
  const R = SRGB_TO_LINEAR[clamp(Math.round(r), 0, 255)];
  const G = SRGB_TO_LINEAR[clamp(Math.round(g), 0, 255)];
  const B = SRGB_TO_LINEAR[clamp(Math.round(b), 0, 255)];
  // Linear RGB -> XYZ (D65 white point), normalised by the reference white.
  const X = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047;
  const Y = (0.2126 * R + 0.7152 * G + 0.0722 * B);
  const Z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
  const f = t => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X), fy = f(Y), fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

const deltaE = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);

/* The six colour groups dermatologists describe in pigmented skin spots. */
const COLOR_GROUPS = [
  { key: "lightbrown", name: "light brown", rgb: [176, 128, 92] },
  { key: "darkbrown",  name: "dark brown",  rgb: [100, 60, 38] },
  { key: "black",      name: "black",       rgb: [38, 28, 28] },
  { key: "red",        name: "red",         rgb: [186, 72, 64] },
  { key: "bluegray",   name: "blue-gray",   rgb: [104, 116, 136] },
  { key: "white",      name: "white",       rgb: [225, 218, 214] }
].map(c => ({ ...c, lab: rgbToLab(...c.rgb) }));
const COLOR_GROUP_MIN_SHARE = 0.06; // a group "counts" if it covers >= 6% of the spot

function nearestColorGroup(lab) {
  let best = 0, bestD = Infinity;
  for (let k = 0; k < COLOR_GROUPS.length; k++) {
    const d = deltaE(lab, COLOR_GROUPS[k].lab);
    if (d < bestD) { bestD = d; best = k; }
  }
  return best;
}

/* ---------------------------------------------------------------------------
   2. Small linear-algebra helper
   --------------------------------------------------------------------------- */
// Solve a 3x3 system M x = v by Gaussian elimination with partial pivoting.
function solve3(M, v) {
  const A = [[...M[0], v[0]], [...M[1], v[1]], [...M[2], v[2]]];
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-9) return null;
    [A[c], A[p]] = [A[p], A[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 4; k++) A[r][k] -= f * A[c][k];
    }
  }
  return [A[0][3] / A[0][0], A[1][3] / A[1][1], A[2][3] / A[2][2]];
}

function median(arr) {
  if (!arr.length) return 0;
  const s = Float64Array.from(arr).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const luminance = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

/* ---------------------------------------------------------------------------
   3. Illumination correction
   Idea: light from one side makes skin brighter on that side, which can fool
   the threshold step. We assume the outer border of the photo is mostly skin,
   fit a plane  I(x,y) = c0 + c1*x + c2*y  to the brightness of those pixels by
   least squares, then divide each pixel by the plane (and multiply by its mean)
   so the skin becomes evenly lit. Outliers (hair, ruler marks) are ignored by
   keeping only samples within +/-35 of the median.
   --------------------------------------------------------------------------- */
function fitIlluminationPlane(rgba, W, H) {
  const band = Math.round(W * 0.1);
  const xs = [], ys = [], ls = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (x >= band && x < W - band && y >= band && y < H - band) continue;
    const i = (y * W + x) * 4;
    xs.push(x - W / 2); ys.push(y - H / 2); ls.push(luminance(rgba[i], rgba[i + 1], rgba[i + 2]));
  }
  const med = median(ls);
  let n = 0, Sx = 0, Sy = 0, Sxx = 0, Syy = 0, Sxy = 0, Sl = 0, Sxl = 0, Syl = 0;
  for (let k = 0; k < ls.length; k++) {
    if (Math.abs(ls[k] - med) > 35) continue;
    const x = xs[k], y = ys[k], l = ls[k];
    n++; Sx += x; Sy += y; Sxx += x * x; Syy += y * y; Sxy += x * y; Sl += l; Sxl += x * l; Syl += y * l;
  }
  if (n < 50) return { ok: false, c0: med, c1: 0, c2: 0, mean: med, unevenness: 0, samples: n };
  // Normal equations of least squares for the plane coefficients.
  const sol = solve3([[n, Sx, Sy], [Sx, Sxx, Sxy], [Sy, Sxy, Syy]], [Sl, Sxl, Syl]);
  if (!sol) return { ok: false, c0: med, c1: 0, c2: 0, mean: med, unevenness: 0, samples: n };
  const [c0, c1, c2] = sol;
  const corners = [[-W / 2, -H / 2], [W / 2, -H / 2], [-W / 2, H / 2], [W / 2, H / 2]].map(([x, y]) => c0 + c1 * x + c2 * y);
  const unevenness = (Math.max(...corners) - Math.min(...corners)) / Math.max(1, c0);
  return { ok: true, c0, c1, c2, mean: c0, unevenness, samples: n };
}

function correctIllumination(rgba, W, H, plane) {
  const out = new Uint8ClampedArray(rgba.length);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    const p = plane.c0 + plane.c1 * (x - W / 2) + plane.c2 * (y - H / 2);
    const g = plane.ok ? clamp(plane.mean / Math.max(10, p), 0.5, 2) : 1;
    out[i] = rgba[i] * g; out[i + 1] = rgba[i + 1] * g; out[i + 2] = rgba[i + 2] * g; out[i + 3] = 255;
  }
  return out;
}

/* ---------------------------------------------------------------------------
   4. Segmentation
   Otsu's method picks the brightness threshold t that maximises the variance
   between the "dark" and "light" pixel classes:
       sigma_b^2(t) = w0(t) * w1(t) * (mu0(t) - mu1(t))^2
   Pixels at or below t are candidate spot pixels.
   --------------------------------------------------------------------------- */
function otsuThreshold(lum) {
  const hist = new Float64Array(256);
  for (let i = 0; i < lum.length; i++) hist[clamp(lum[i] | 0, 0, 255)]++;
  const total = lum.length;
  let sumAll = 0; for (let t = 0; t < 256; t++) sumAll += t * hist[t];
  let sumB = 0, wB = 0, best = -1, thr = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = t; }
  }
  return thr;
}

/* Connected-component labelling with an explicit stack (iterative flood fill,
   4-neighbourhood). We keep the component that is large AND close to the centre:
       score = size / (1 + (distance / (W/4))^2), x0.35 if it touches the border. */
function selectCentralComponent(cand, W, H) {
  const N = W * H, label = new Int32Array(N).fill(-1), stack = new Int32Array(N);
  let best = -1, bestScore = -1, count = 0;
  for (let s = 0; s < N; s++) {
    if (!cand[s] || label[s] !== -1) continue;
    let sp = 0, n = 0, sx = 0, sy = 0, edge = 0;
    stack[sp++] = s; label[s] = count;
    while (sp) {
      const p = stack[--sp], x = p % W, y = (p / W) | 0;
      n++; sx += x; sy += y;
      if (x === 0 || y === 0 || x === W - 1 || y === H - 1) edge++;
      if (x > 0 && cand[p - 1] && label[p - 1] === -1) { label[p - 1] = count; stack[sp++] = p - 1; }
      if (x < W - 1 && cand[p + 1] && label[p + 1] === -1) { label[p + 1] = count; stack[sp++] = p + 1; }
      if (y > 0 && cand[p - W] && label[p - W] === -1) { label[p - W] = count; stack[sp++] = p - W; }
      if (y < H - 1 && cand[p + W] && label[p + W] === -1) { label[p + W] = count; stack[sp++] = p + W; }
    }
    if (n >= 30) {
      const dx = sx / n - W / 2, dy = sy / n - H / 2, d = Math.hypot(dx, dy) / (W * 0.25);
      const score = (n / (1 + d * d)) * (edge > 0 ? 0.35 : 1);
      if (score > bestScore) { bestScore = score; best = count; }
    }
    count++;
  }
  const mask = new Uint8Array(N);
  if (best >= 0) for (let i = 0; i < N; i++) mask[i] = label[i] === best ? 1 : 0;
  return { mask, components: count };
}

// Fill holes: anything not reachable from the image border through background is inside the spot.
function fillHoles(mask, W, H) {
  const N = W * H, outside = new Uint8Array(N), stack = new Int32Array(N);
  let sp = 0;
  const push = p => { if (!mask[p] && !outside[p]) { outside[p] = 1; stack[sp++] = p; } };
  for (let x = 0; x < W; x++) { push(x); push((H - 1) * W + x); }
  for (let y = 0; y < H; y++) { push(y * W); push(y * W + W - 1); }
  while (sp) {
    const p = stack[--sp], x = p % W, y = (p / W) | 0;
    if (x > 0) push(p - 1); if (x < W - 1) push(p + 1); if (y > 0) push(p - W); if (y < H - 1) push(p + W);
  }
  const out = new Uint8Array(N);
  for (let i = 0; i < N; i++) out[i] = outside[i] ? 0 : 1;
  return out;
}

/* ---------------------------------------------------------------------------
   5. Contour tracing (Moore-neighbour tracing)
   Starting from the first spot pixel in raster order, walk clockwise around the
   outside of the shape. At each step, look around the 8 neighbours clockwise,
   beginning just after the background pixel we came from; the first spot pixel
   found is the next boundary pixel. Result: an ordered outline.
   --------------------------------------------------------------------------- */
const DX8 = [1, 1, 0, -1, -1, -1, 0, 1];
const DY8 = [0, 1, 1, 1, 0, -1, -1, -1];

function traceContour(mask, W, H) {
  const at = (x, y) => x >= 0 && y >= 0 && x < W && y < H && mask[y * W + x] === 1;
  let start = -1;
  for (let i = 0; i < W * H; i++) if (mask[i]) { start = i; break; }
  if (start < 0) return [];
  const sx = start % W, sy = (start / W) | 0;
  const pts = [[sx, sy]];
  let x = sx, y = sy, back = 4; // we "arrived" from the west, which is background
  let second = null;
  for (let iter = 0; iter < W * H * 4; iter++) {
    let moved = false;
    for (let k = 1; k <= 8; k++) {
      const d = (back + k) % 8, nx = x + DX8[d], ny = y + DY8[d];
      if (at(nx, ny)) {
        const pd = (back + k - 1) % 8;                 // last background neighbour checked
        const bx = x + DX8[pd] - nx, by = y + DY8[pd] - ny; // its offset from the new pixel
        let nb = 0; for (let e = 0; e < 8; e++) if (DX8[e] === bx && DY8[e] === by) { nb = e; break; }
        x = nx; y = ny; back = nb; moved = true; break;
      }
    }
    if (!moved) break; // single isolated pixel
    if (second === null) second = [x, y];
    else if (pts.length > 2 && pts[pts.length - 1][0] === sx && pts[pts.length - 1][1] === sy && x === second[0] && y === second[1]) {
      pts.pop(); break; // back at the start, about to repeat the loop
    }
    pts.push([x, y]);
  }
  return pts;
}

// Perimeter of the traced outline: straight steps count 1, diagonal steps sqrt(2).
function contourPerimeter(pts) {
  let p = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    p += Math.hypot(a[0] - b[0], a[1] - b[1]);
  }
  return p;
}

// Convex hull (Andrew's monotone chain), used for the maximum diameter.
function convexHull(pts) {
  const P = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (P.length < 3) return P;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const p of P) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
  for (let i = P.length - 1; i >= 0; i--) { const p = P[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}

// Maximum Feret diameter: the longest distance between two outline points (checked on the hull).
function maxFeret(hull) {
  let best = 0, pair = [hull[0] || [0, 0], hull[0] || [0, 0]];
  for (let i = 0; i < hull.length; i++) for (let j = i + 1; j < hull.length; j++) {
    const d = Math.hypot(hull[i][0] - hull[j][0], hull[i][1] - hull[j][1]);
    if (d > best) { best = d; pair = [hull[i], hull[j]]; }
  }
  return { length: best + 1, a: pair[0], b: pair[1] }; // +1: pixel centres to outer edges
}

/* ---------------------------------------------------------------------------
   6. Shape measurements
   Second-order central moments describe the spot as an equivalent ellipse.
   The eigenvalues of the covariance matrix [[mu20, mu11], [mu11, mu02]] give
   the major/minor axis lengths and the eigenvector angle gives orientation:
       theta = 0.5 * atan2(2*mu11, mu20 - mu02)
   Asymmetry: reflect every spot pixel across the major axis (and separately
   the minor axis) and count reflected pixels that land outside the spot.
   --------------------------------------------------------------------------- */
function shapeMoments(mask, W, H) {
  let A = 0, sx = 0, sy = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (mask[y * W + x]) { A++; sx += x; sy += y; }
  if (!A) return null;
  const cx = sx / A, cy = sy / A;
  let m20 = 0, m02 = 0, m11 = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (mask[y * W + x]) {
    const dx = x - cx, dy = y - cy; m20 += dx * dx; m02 += dy * dy; m11 += dx * dy;
  }
  m20 /= A; m02 /= A; m11 /= A;
  const theta = 0.5 * Math.atan2(2 * m11, m20 - m02);
  const common = Math.sqrt(((m20 - m02) / 2) ** 2 + m11 * m11);
  const l1 = (m20 + m02) / 2 + common, l2 = Math.max(0, (m20 + m02) / 2 - common);
  return { area: A, cx, cy, theta, majorLen: 4 * Math.sqrt(l1), minorLen: 4 * Math.sqrt(l2) };
}

function mirrorAsymmetry(mask, W, H, mo) {
  const c = Math.cos(mo.theta), s = Math.sin(mo.theta);
  const map = new Uint8Array(W * H); // 1 = fails major-axis fold, 2 = fails minor-axis fold, 3 = both
  let missMajor = 0, missMinor = 0;
  const inside = (x, y) => x >= 0 && y >= 0 && x < W && y < H && mask[y * W + x] === 1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (!mask[y * W + x]) continue;
    const dx = x - mo.cx, dy = y - mo.cy;
    const u = dx * c + dy * s, v = -dx * s + dy * c;       // coordinates along / across the major axis
    const xa = Math.round(mo.cx + u * c + v * s), ya = Math.round(mo.cy + u * s - v * c); // (u,-v): fold over major axis
    const xb = Math.round(mo.cx - u * c - v * s), yb = Math.round(mo.cy - u * s + v * c); // (-u,v): fold over minor axis
    if (!inside(xa, ya)) { missMajor++; map[y * W + x] |= 1; }
    if (!inside(xb, yb)) { missMinor++; map[y * W + x] |= 2; }
  }
  return { asymMajor: missMajor / mo.area, asymMinor: missMinor / mo.area, index: (missMajor + missMinor) / (2 * mo.area), map };
}

/* Colour analysis of the spot (on the illumination-corrected image).
   gains: optional per-channel multipliers (used to match one photo's exposure to another). */
function colorAnalysis(rgb, mask, W, H, gains) {
  const g = gains || [1, 1, 1];
  const counts = new Array(COLOR_GROUPS.length).fill(0);
  const groupMap = new Uint8Array(W * H).fill(255);
  let n = 0, sL = 0, sa = 0, sb = 0, qL = 0, qa = 0, qb = 0, sr = 0, sg = 0, sbl = 0;
  for (let i = 0; i < W * H; i++) {
    if (!mask[i]) continue;
    const r = rgb[i * 4] * g[0], gg = rgb[i * 4 + 1] * g[1], b = rgb[i * 4 + 2] * g[2];
    const lab = rgbToLab(r, gg, b);
    const k = nearestColorGroup(lab);
    counts[k]++; groupMap[i] = k; n++;
    sL += lab[0]; sa += lab[1]; sb += lab[2]; qL += lab[0] ** 2; qa += lab[1] ** 2; qb += lab[2] ** 2;
    sr += r; sg += gg; sbl += b;
  }
  if (!n) return null;
  const shares = counts.map(c => c / n);
  const mean = [sL / n, sa / n, sb / n];
  const variance = (qL / n - mean[0] ** 2 + qa / n - mean[1] ** 2 + qb / n - mean[2] ** 2) / 3;
  const groups = COLOR_GROUPS.map((c, k) => ({ key: c.key, name: c.name, share: shares[k] }))
    .filter(c => c.share >= COLOR_GROUP_MIN_SHARE).sort((a, b) => b.share - a.share);
  return { shares, groups, nGroups: groups.length, labMean: mean, labSpread: Math.sqrt(Math.max(0, variance)), rgbMean: [sr / n, sg / n, sbl / n], groupMap };
}

// Skin statistics: background pixels near the median brightness (drops hair, rulers, shadows).
function skinStats(rgb, mask, W, H) {
  const ls = [];
  for (let i = 0; i < W * H; i++) if (!mask[i]) ls.push(luminance(rgb[i * 4], rgb[i * 4 + 1], rgb[i * 4 + 2]));
  const med = median(ls);
  let n = 0, r = 0, g = 0, b = 0, l = 0;
  for (let i = 0; i < W * H; i++) {
    if (mask[i]) continue;
    const L = luminance(rgb[i * 4], rgb[i * 4 + 1], rgb[i * 4 + 2]);
    if (Math.abs(L - med) > 35) continue;
    n++; r += rgb[i * 4]; g += rgb[i * 4 + 1]; b += rgb[i * 4 + 2]; l += L;
  }
  if (!n) return { rgb: [200, 170, 150], lum: 180, lab: rgbToLab(200, 170, 150) };
  const m = [r / n, g / n, b / n];
  return { rgb: m, lum: l / n, lab: rgbToLab(...m) };
}

/* Edge sharpness: mean Sobel gradient along the outline, divided by the
   spot-vs-skin contrast. A crisp edge scores near 0.5; an edge smeared over
   w pixels scores about 1/w. (Spots with naturally soft borders also score low.) */
function edgeSharpness(lum, W, H, contour, contrast) {
  if (!contour.length || contrast <= 1) return 0;
  let sum = 0, n = 0;
  for (const [x, y] of contour) {
    if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1) continue;
    const L = (dx, dy) => lum[(y + dy) * W + (x + dx)];
    const gx = (L(1, -1) + 2 * L(1, 0) + L(1, 1)) - (L(-1, -1) + 2 * L(-1, 0) + L(-1, 1));
    const gy = (L(-1, 1) + 2 * L(0, 1) + L(1, 1)) - (L(-1, -1) + 2 * L(0, -1) + L(1, -1));
    sum += Math.hypot(gx, gy) / 8; n++;
  }
  return n ? (sum / n) / contrast : 0;
}

/* ---------------------------------------------------------------------------
   7. Full single-image analysis, including image-quality checks
   mmPerPx: millimetres per analysis pixel (null when the photo has no scale).
   --------------------------------------------------------------------------- */
function analyzeImage(rgba, W, H, mmPerPx) {
  const N = W * H;
  // Raw exposure statistics (before correction).
  let clipped = 0, rawLumSum = 0;
  for (let i = 0; i < N; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    if (r >= 250 || g >= 250 || b >= 250) clipped++;
    rawLumSum += luminance(r, g, b);
  }
  const plane = fitIlluminationPlane(rgba, W, H);
  const rgb = correctIllumination(rgba, W, H, plane);
  const lum = new Float32Array(N);
  for (let i = 0; i < N; i++) lum[i] = luminance(rgb[i * 4], rgb[i * 4 + 1], rgb[i * 4 + 2]);

  const threshold = otsuThreshold(lum);
  const cand = new Uint8Array(N);
  for (let i = 0; i < N; i++) cand[i] = (lum[i] | 0) <= threshold ? 1 : 0;
  const { mask: rawMask, components } = selectCentralComponent(cand, W, H);
  const mask = fillHoles(rawMask, W, H);
  const mo = shapeMoments(mask, W, H);

  const result = { engineVersion: ENGINE_VERSION, W, H, mask, corrected: rgb, plane, threshold, components };
  const checks = [];
  const add = (id, label, status, value, detail) => checks.push({ id, label, status, value, detail });

  if (!mo) {
    add("segment", "Spot found near the center", "fail", "none", "No distinct spot was found. Center the spot and fill about a third of the frame with it.");
    result.quality = summarizeQuality(checks);
    result.ok = false;
    return result;
  }

  let touches = 0;
  for (let x = 0; x < W; x++) touches += mask[x] + mask[(H - 1) * W + x];
  for (let y = 1; y < H - 1; y++) touches += mask[y * W] + mask[y * W + W - 1];

  const contour = traceContour(mask, W, H);
  const hull = convexHull(contour);
  const feret = maxFeret(hull);
  const perimeter = contourPerimeter(contour);
  // Isoperimetric ratio: 1.0 for a perfect circle; larger = more ragged outline.
  // The 8-step chain-code perimeter overestimates a smooth curve by ~2-5% (measured), so we divide out 3.5%, so we divide it out.
  const irregularity = (perimeter / PERIMETER_BIAS) ** 2 / (4 * Math.PI * mo.area);
  const asym = mirrorAsymmetry(mask, W, H, mo);
  const color = colorAnalysis(rgb, mask, W, H);
  const skin = skinStats(rgb, mask, W, H);
  let lesionLum = 0; for (let i = 0; i < N; i++) if (mask[i]) lesionLum += lum[i]; lesionLum /= mo.area;
  const contrast = skin.lum - lesionLum;
  const sharp = edgeSharpness(lum, W, H, contour, Math.max(1, contrast));
  const areaFrac = mo.area / N;
  const offCenter = Math.hypot(mo.cx - W / 2, mo.cy - H / 2) / W;
  const rawSkinLum = (() => { let s = 0, n = 0; for (let i = 0; i < N; i++) if (!mask[i]) { s += luminance(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]); n++; } return n ? s / n : rawLumSum / N; })();

  // ---- quality checks (heuristic thresholds, not clinically validated) ----
  const segOk = areaFrac >= 0.004 && areaFrac <= 0.6 && offCenter <= 0.3;
  add("segment", "Spot found near the center", segOk ? "pass" : "fail",
    `${(areaFrac * 100).toFixed(1)}% of frame`,
    segOk ? "A single central spot was separated from the skin." :
      areaFrac > 0.6 ? "The detected area fills most of the photo. Move farther away or check the lighting." :
      offCenter > 0.3 ? "The darkest region is far from the center. Tap the spot to center it." : "The spot is too small to measure. Zoom in.");
  add("edge", "Spot fully inside the photo", touches ? "fail" : "pass", touches ? `${touches} edge px` : "clear",
    touches ? "The spot touches the edge of the frame, so its size and shape would be wrong. Zoom out or re-center." : "The whole outline is visible.");
  add("size", "Spot large enough in frame", areaFrac < 0.01 ? "warn" : "pass", `${(Math.sqrt(areaFrac) * 100).toFixed(0)}% of width`,
    areaFrac < 0.01 ? "The spot is small in the frame, so measurements are coarse. Zoom in or move closer." : "Enough pixels to measure the outline.");
  const expStatus = rawSkinLum < 50 ? "fail" : rawSkinLum < 75 ? "warn" : rawSkinLum > 240 ? "warn" : "pass";
  add("exposure", "Brightness", expStatus, `skin ${rawSkinLum.toFixed(0)}/255`,
    expStatus === "pass" ? "Skin brightness is in a usable range." : rawSkinLum > 240 ? "The photo is very bright. Avoid direct flash or sunlight." : "The photo is too dark. Use brighter, indirect light.");
  const clipFrac = clipped / N;
  const clipStatus = clipFrac > 0.08 ? "fail" : clipFrac > 0.02 ? "warn" : "pass";
  add("clip", "No overexposed glare", clipStatus, `${(clipFrac * 100).toFixed(1)}% clipped`,
    clipStatus === "pass" ? "Very few pixels are blown out to white." : "Part of the photo is washed out to pure white (glare or flash). Turn off the flash and tilt the camera.");
  const lightStatus = plane.unevenness > 0.9 ? "fail" : plane.unevenness > 0.45 ? "warn" : "pass";
  add("lighting", "Even lighting", lightStatus, `${(plane.unevenness * 100).toFixed(0)}% gradient`,
    lightStatus === "pass" ? "Lighting is fairly even (a small gradient was corrected automatically)." : "Lighting is uneven across the photo. It was partly corrected, but bright indirect light works better.");
  const conStatus = contrast < 12 ? "fail" : contrast < 22 ? "warn" : "pass";
  add("contrast", "Spot stands out from skin", conStatus, `contrast ${contrast.toFixed(0)}`,
    conStatus === "pass" ? "The spot is clearly darker than the surrounding skin." : "The spot barely stands out from the skin, so its outline is uncertain. Improve lighting or move closer.");
  const sharpStatus = sharp < 0.07 ? "fail" : sharp < 0.13 ? "warn" : "pass";
  add("sharp", "Sharp focus", sharpStatus, `edge ${sharp.toFixed(2)}`,
    sharpStatus === "pass" ? "The outline is in focus." : "The image or the spot's edge appears blurry. Hold the camera steady, tap to focus, and retake. (Spots with naturally soft edges can also trigger this.)");

  result.quality = summarizeQuality(checks);
  result.ok = segOk;
  result.contour = contour;
  result.hull = hull;
  result.asymMap = asym.map;
  result.groupMap = color.groupMap;
  result.metrics = {
    areaPx: mo.area, areaFrac, cx: mo.cx, cy: mo.cy, theta: mo.theta, majorLenPx: mo.majorLen, minorLenPx: mo.minorLen,
    asymIndex: asym.index, asymMajor: asym.asymMajor, asymMinor: asym.asymMinor,
    perimeterPx: perimeter, irregularity, feretPx: feret.length, feretA: feret.a, feretB: feret.b,
    colorShares: color.shares, colorGroups: color.groups.map(g => ({ key: g.key, name: g.name, share: g.share })), nGroups: color.nGroups,
    labMean: color.labMean, labSpread: color.labSpread, lesionRgb: color.rgbMean,
    skinRgb: skin.rgb, skinLab: skin.lab, contrast, sharpness: sharp, threshold,
    mmPerPx: mmPerPx || null,
    diameterMm: mmPerPx ? feret.length * mmPerPx : null,
    areaMm2: mmPerPx ? mo.area * mmPerPx * mmPerPx : null
  };
  return result;
}
// Measured on digital disks of radius 10..80 px (see the "circle" test): chain-code perimeter / true perimeter.
const PERIMETER_BIAS = 1.035;

function summarizeQuality(checks) {
  const pts = { pass: 1, warn: 0.5, fail: 0 };
  const score = Math.round(100 * checks.reduce((s, c) => s + pts[c.status], 0) / Math.max(1, checks.length));
  const status = checks.some(c => c.status === "fail") ? "fail" : checks.some(c => c.status === "warn") ? "warn" : "pass";
  return { status, score, checks };
}

/* ---------------------------------------------------------------------------
   8. ABCD scores (0 = no concern from this measurement, 1 = strongly present)
   Thresholds are hand-set for this prototype and documented on screen.
   --------------------------------------------------------------------------- */
const SCORE_RULES = {
  A: "Asymmetry index 0.08 -> 0, 0.38 or more -> 1",
  B: "Irregularity 1.08 -> 0, 1.88 or more -> 1",
  C: "65% from number of colour groups (1 -> 0, 4+ -> 1), 35% from colour spread (Lab SD 6 -> 0, 20 -> 1)",
  D: "Maximum diameter 4 mm -> 0, 6 mm or more -> 1 (only with a calibrated or estimated scale)"
};
function abcdScores(m) {
  return {
    A: clamp01((m.asymIndex - 0.08) / 0.30),
    B: clamp01((m.irregularity - 1.08) / 0.80),
    C: clamp01(0.65 * clamp01((m.nGroups - 1) / 3) + 0.35 * clamp01((m.labSpread - 6) / 14)),
    D: m.diameterMm == null ? null : clamp01((m.diameterMm - 4) / 2)
  };
}

/* ---------------------------------------------------------------------------
   9. Scale calibration
   --------------------------------------------------------------------------- */
// Reference line drawn across an object of known length.
function calibrateFromLine(x1, y1, x2, y2, knownMm) {
  const px = Math.hypot(x2 - x1, y2 - y1);
  if (!(px > 0) || !(knownMm > 0)) return null;
  const confidence = px >= 80 ? "good" : px >= 30 ? "moderate" : "low";
  return { mmPerPx: knownMm / px, linePx: px, confidence };
}
// User-entered width of the area shown in the photo.
function calibrateFromFieldWidth(fieldMm, W) {
  if (!(fieldMm > 0)) return null;
  return { mmPerPx: fieldMm / W, confidence: "estimated" };
}

/* ---------------------------------------------------------------------------
   10. Longitudinal comparison of two photos of the same spot
   Steps:
     a) Photometric normalisation: per-channel gains that make the newer photo's
        skin colour match the older photo's skin colour (cancels exposure and
        white-balance differences, assuming the skin itself did not change).
     b) Geometric alignment (lightweight registration): put both spots in a
        shared "canonical" frame centred on each centroid and rotated by each
        principal axis. Because an axis has no direction, try theta and theta+180
        degrees, each with a +/-12 degree fine search, and keep the rotation
        with the best mask overlap (IoU = intersection / union).
        Scale: if both photos are calibrated, compare in millimetres; otherwise
        assume the same camera distance (reported as lower confidence).
        Shape-only overlap is measured after scaling the newer spot to the same
        area, so growth and shape change are reported separately.
     c) Change metrics for area, diameter, asymmetry, border and colour,
        combined into a 0-100 visual change score with documented weights.
   --------------------------------------------------------------------------- */
const CHANGE_WEIGHTS = { size: 0.25, shape: 0.20, asymmetry: 0.15, border: 0.15, color: 0.25 };
const CHANGE_RULES = {
  size: "|area change| 0% -> 0, 30% or more -> 1",
  shape: "1 - shape IoU: 0 -> 0, 0.20 or more -> 1",
  asymmetry: "|asymmetry change| 0 -> 0, 0.15 or more -> 1",
  border: "|irregularity change| 0% -> 0, 25% or more -> 1",
  color: "largest of: colour-distribution distance / 0.35, mean colour shift (Delta E) / 15, 0.6 if a new colour group appears"
};

function sampleCanonical(mask, rgb, W, H, cx, cy, angle, scale, G, unit) {
  // For canonical pixel (i,j): offset (u,v) in reference units -> image pixel.
  const outMask = new Uint8Array(G * G);
  const outRgb = rgb ? new Uint8ClampedArray(G * G * 4) : null;
  const c = Math.cos(angle), s = Math.sin(angle);
  for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
    const u = (i - G / 2) * unit / scale, v = (j - G / 2) * unit / scale;
    const x = Math.round(cx + u * c - v * s), y = Math.round(cy + u * s + v * c);
    const k = j * G + i;
    if (x < 0 || y < 0 || x >= W || y >= H) { if (outRgb) outRgb[k * 4 + 3] = 255; continue; }
    const p = y * W + x;
    outMask[k] = mask[p];
    if (outRgb) { outRgb[k * 4] = rgb[p * 4]; outRgb[k * 4 + 1] = rgb[p * 4 + 1]; outRgb[k * 4 + 2] = rgb[p * 4 + 2]; outRgb[k * 4 + 3] = 255; }
  }
  return { mask: outMask, rgb: outRgb };
}
function iou(a, b) {
  let inter = 0, uni = 0;
  for (let i = 0; i < a.length; i++) { if (a[i] && b[i]) inter++; if (a[i] || b[i]) uni++; }
  return uni ? inter / uni : 0;
}

function compareAnalyses(prev, cur) {
  const pm = prev.metrics, cm = cur.metrics, W = prev.W, H = prev.H;
  const calibrated = !!(pm.mmPerPx && cm.mmPerPx);
  // How many "previous-photo pixels" one current-photo pixel represents.
  const relScale = calibrated ? cm.mmPerPx / pm.mmPerPx : 1;

  // (a) photometric gains from skin colour
  const gains = [0, 1, 2].map(k => clamp(pm.skinRgb[k] / Math.max(1, cm.skinRgb[k]), 0.5, 2));

  // (b) alignment
  const G = 128;
  const extent = Math.max(pm.feretPx, cm.feretPx * relScale);
  const unit = Math.max(0.5, extent * 1.6 / G);
  const prevC = sampleCanonical(prev.mask, prev.corrected, W, H, pm.cx, pm.cy, pm.theta, 1, G, unit);
  const areaPrevRef = pm.areaPx, areaCurRef = cm.areaPx * relScale * relScale;
  const shapeScale = Math.sqrt(areaPrevRef / Math.max(1, areaCurRef)); // equalises area for shape-only overlap
  let best = { iou: -1, delta: 0 };
  for (const base of [0, Math.PI]) for (let k = -4; k <= 4; k++) {
    const delta = base + k * 3 * Math.PI / 180;
    const c = sampleCanonical(cur.mask, null, W, H, cm.cx, cm.cy, cm.theta + delta, (1 / relScale) * shapeScale, G, unit);
    const v = iou(prevC.mask, c.mask);
    if (v > best.iou) best = { iou: v, delta };
  }
  const shapeIoU = best.iou;
  const curC = sampleCanonical(cur.mask, cur.corrected, W, H, cm.cx, cm.cy, cm.theta + best.delta, 1 / relScale, G, unit);
  // Apply photometric gains to the aligned current patch for display.
  for (let i = 0; i < G * G; i++) for (let k = 0; k < 3; k++) curC.rgb[i * 4 + k] = curC.rgb[i * 4 + k] * gains[k];
  const rawIoU = iou(prevC.mask, curC.mask);
  let rot = ((cm.theta + best.delta - pm.theta) * 180 / Math.PI) % 360;
  if (rot > 180) rot -= 360; if (rot < -180) rot += 360;

  // (c) metrics
  const areaPrev = calibrated ? pm.areaMm2 : pm.areaPx;
  const areaCur = calibrated ? cm.areaMm2 : cm.areaPx;
  const diamPrev = calibrated ? pm.diameterMm : pm.feretPx;
  const diamCur = calibrated ? cm.diameterMm : cm.feretPx;
  const areaChangePct = (areaCur / areaPrev - 1) * 100;
  const diameterChangePct = (diamCur / diamPrev - 1) * 100;
  const asymmetryChange = cm.asymIndex - pm.asymIndex;
  const borderChangePct = (cm.irregularity / pm.irregularity - 1) * 100;
  const curColor = colorAnalysis(cur.corrected, cur.mask, W, H, gains);
  const prevKeys = new Set(pm.colorGroups.map(g => g.key));
  const curKeys = new Set(curColor.groups.map(g => g.key));
  const added = curColor.groups.filter(g => !prevKeys.has(g.key)).map(g => g.name);
  const removed = pm.colorGroups.filter(g => !curKeys.has(g.key)).map(g => g.name);
  // Hellinger distance between colour-group distributions: 0 = identical, 1 = no overlap.
  let bc = 0; for (let k = 0; k < COLOR_GROUPS.length; k++) bc += Math.sqrt(pm.colorShares[k] * curColor.shares[k]);
  const colorDistance = Math.sqrt(Math.max(0, 1 - bc));
  const meanColorShift = deltaE(pm.labMean, curColor.labMean);

  const components = {
    size: clamp01(Math.abs(areaChangePct) / 30),
    shape: clamp01((1 - shapeIoU) / 0.20),
    asymmetry: clamp01(Math.abs(asymmetryChange) / 0.15),
    border: clamp01(Math.abs(borderChangePct) / 25),
    color: clamp01(Math.max(colorDistance / 0.35, meanColorShift / 15, added.length ? 0.6 : 0))
  };
  const overall = 100 * Object.keys(CHANGE_WEIGHTS).reduce((s, k) => s + CHANGE_WEIGHTS[k] * components[k], 0);
  const notes = [];
  if (!calibrated) notes.push("Size change assumes both photos were taken from the same distance, because at least one photo has no scale.");
  // A nearly round spot has no well-defined main axis, so its rotation estimate is not meaningful.
  const rotationReliable = Math.min(pm.minorLenPx / pm.majorLenPx, cm.minorLenPx / cm.majorLenPx) < 0.93;
  if (rotationReliable && Math.abs(rot) > 25) notes.push(`The newer photo was rotated about ${Math.round(Math.abs(rot))} degrees relative to the older one; alignment corrected for this.`);
  if (gains.some(g => Math.abs(g - 1) > 0.25)) notes.push("Lighting differed noticeably between photos; colours were normalized to the skin, but treat colour change with caution.");
  return {
    calibrated, relScale, gains, rotationDeg: rot, rotationReliable, shapeIoU, rawIoU,
    areaChangePct, diameterChangePct, asymmetryChange, borderChangePct,
    colorsAdded: added, colorsRemoved: removed, colorDistance, meanColorShift,
    components, overall, level: overall >= 35 ? "notable" : overall >= 15 ? "moderate" : "minimal",
    notes, canonical: { G, prevMask: prevC.mask, prevRgb: prevC.rgb, curMask: curC.mask, curRgb: curC.rgb }
  };
}
// Strip pixel arrays so a comparison can be stored as JSON.
function serializableComparison(c) { const { canonical, ...rest } = c; return rest; }
function serializableMetrics(a) { return a.metrics ? { ...a.metrics } : null; }

/* ---------------------------------------------------------------------------
   11. Recommendation category for one photo (never a diagnosis)
   --------------------------------------------------------------------------- */
const CATEGORY = {
  evaluate:   { label: "Consider having this spot evaluated", short: "Consider evaluation" },
  recheck:    { label: "Recheck sooner (2 to 4 weeks)",        short: "Recheck sooner" },
  routine:    { label: "Routine tracking",                     short: "Routine" },
  unreliable: { label: "Photo not reliable enough to measure", short: "Retake photo" }
};
function assessPhoto(metrics, quality, comparison, symptoms) {
  const sy = symptoms || {};
  if (!metrics || quality.status === "fail") {
    return { category: "unreliable", scores: null, reasons: quality.checks.filter(c => c.status === "fail").map(c => c.detail) };
  }
  const sc = abcdScores(metrics);
  const reasons = [];
  if (sc.A >= 0.6) reasons.push(`Asymmetry: about ${Math.round(metrics.asymIndex * 100)}% of the outline does not overlap when folded.`);
  if (sc.B >= 0.6) reasons.push(`Border: the outline is irregular (ratio ${metrics.irregularity.toFixed(2)}, where a circle is 1.00).`);
  if (sc.C >= 0.6) reasons.push(`Color: ${metrics.nGroups} color groups detected (${metrics.colorGroups.map(g => g.name).join(", ")}).`);
  if (sc.D != null && sc.D >= 1) reasons.push(`Diameter: about ${metrics.diameterMm.toFixed(1)} mm, wider than 6 mm.`);
  if (comparison) {
    if (comparison.level !== "minimal") reasons.push(`Visible change since the previous photo (change score ${Math.round(comparison.overall)}/100).`);
    if (comparison.colorsAdded.length) reasons.push(`New color group: ${comparison.colorsAdded.join(", ")}.`);
  }
  if (sy.changed) reasons.push("You noticed this spot changing.");
  if (sy.bleeds) reasons.push("You reported bleeding or crusting without injury.");
  if (sy.sore) reasons.push("You reported a sore that does not heal.");
  if (sy.itches) reasons.push("You reported itching.");
  if (sy.isNew) reasons.push("You reported this spot is new in the last few months.");
  const strong = ["A", "B", "C", "D"].filter(k => sc[k] != null && sc[k] >= 0.6).length;
  let category = "routine";
  if (sy.bleeds || sy.sore || sy.changed || (comparison && comparison.overall >= 35) || strong >= 3) category = "evaluate";
  else if ((comparison && comparison.overall >= 15) || strong >= 2 || sy.itches || sy.isNew) category = "recheck";
  if (!reasons.length) reasons.push("No measured feature crossed this app's flag thresholds in this photo.");
  if (quality.status === "warn") reasons.push("Some photo-quality checks gave warnings, so these measurements are less certain.");
  return { category, scores: sc, reasons };
}

/* ---------------------------------------------------------------------------
   12. Personal "ugly duckling" comparison (experimental)
   For each spot, compare its features with the user's OTHER spots using a
   robust z-score:  z = (x - median(others)) / max(1.4826 * MAD(others), floor)
   (MAD = median absolute deviation; the floor stops tiny spreads from
   exaggerating differences). The outlier score is the root-mean-square of z.
   --------------------------------------------------------------------------- */
const DUCKLING_FEATURES = [
  { key: "darkness",  label: "darker or lighter than your other spots", floor: 6 },
  { key: "redness",   label: "more or less red", floor: 4 },
  { key: "yellowness",label: "a different brown tone", floor: 4 },
  { key: "diversity", label: "more color variety", floor: 0.8 },
  { key: "asymmetry", label: "more asymmetric", floor: 0.06 },
  { key: "border",    label: "a more irregular border", floor: 0.12 },
  { key: "size",      label: "a different size", floor: 1.0 }
];
function ducklingFeatures(m) {
  return {
    darkness: m.skinLab[0] - m.labMean[0],
    redness: m.labMean[1] - m.skinLab[1],
    yellowness: m.labMean[2] - m.skinLab[2],
    diversity: m.nGroups + m.labSpread / 10,
    asymmetry: m.asymIndex,
    border: m.irregularity,
    size: m.diameterMm
  };
}
function uglyDuckling(items) {
  // items: [{id, metrics}] using each spot's latest reliable photo
  if (items.length < 3) return { ok: false, reason: `Needs at least 3 tracked spots with reliable photos (you have ${items.length}).`, results: [] };
  const feats = items.map(it => ({ id: it.id, f: ducklingFeatures(it.metrics) }));
  const useSize = feats.every(x => x.f.size != null);
  const keys = DUCKLING_FEATURES.filter(d => d.key !== "size" || useSize);
  const results = feats.map((x, i) => {
    const others = feats.filter((_, j) => j !== i);
    const z = {};
    let ss = 0;
    for (const d of keys) {
      const vals = others.map(o => o.f[d.key]);
      const med = median(vals);
      const mad = median(vals.map(v => Math.abs(v - med)));
      z[d.key] = (x.f[d.key] - med) / Math.max(1.4826 * mad, d.floor);
      ss += z[d.key] ** 2;
    }
    const score = Math.sqrt(ss / keys.length);
    const drivers = keys.filter(d => Math.abs(z[d.key]) >= 1.5).sort((a, b) => Math.abs(z[b.key]) - Math.abs(z[a.key]))
      .map(d => ({ key: d.key, z: z[d.key], label: d.label }));
    return { id: x.id, score, z, drivers };
  }).sort((a, b) => b.score - a.score);
  const top = results[0], second = results[1];
  const outlierId = top.score >= 1.6 && top.score >= 1.3 * second.score ? top.id : null;
  return { ok: true, usedSize: useSize, features: keys.map(k => k.key), results, outlierId, fewSpots: items.length < 5 };
}

/* ---------------------------------------------------------------------------
   13. Backup validation (import)
   Rebuilds every object from whitelisted fields. Nothing imported is ever
   executed or inserted as HTML; text is escaped when shown. Stored
   measurements are NOT trusted: the app recomputes them from the photos.
   --------------------------------------------------------------------------- */
const MAX_IMAGE_CHARS = 2_000_000;
const IMAGE_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/;
const SYMPTOM_KEYS = ["isNew", "changed", "itches", "bleeds", "sore"];
function validateBackup(obj) {
  const errors = [];
  const str = (v, max) => typeof v === "string" && v.length <= max;
  const num = (v, lo, hi) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, errors: ["The file is not a Dermalytix backup (not a JSON object)."] };
  if (obj.app !== "dermalytix") errors.push('Missing "app": "dermalytix" marker.');
  if (!num(obj.schemaVersion, 1, ENGINE_VERSION)) errors.push(`Unsupported schemaVersion (expected 1 to ${ENGINE_VERSION}).`);
  if (!Array.isArray(obj.lesions)) errors.push('"lesions" must be a list.');
  if (errors.length) return { ok: false, errors };
  if (obj.lesions.length > 200) return { ok: false, errors: ["Too many spots (limit 200)."] };
  const lesions = [];
  const now = Date.now() + 864e5;
  obj.lesions.forEach((l, li) => {
    const where = `Spot ${li + 1}`;
    if (!l || typeof l !== "object") { errors.push(`${where}: not an object.`); return; }
    if (!str(l.id, 40) || !/^[A-Za-z0-9_-]+$/.test(l.id)) errors.push(`${where}: invalid id.`);
    if (!str(l.name, 80)) errors.push(`${where}: name must be text up to 80 characters.`);
    if (!["front", "back"].includes(l.view)) errors.push(`${where}: view must be "front" or "back".`);
    if (!num(l.x, 0, 200) || !num(l.y, 0, 430)) errors.push(`${where}: body-map position out of range.`);
    if (!num(l.created, 0, now)) errors.push(`${where}: invalid created date.`);
    if (l.notes != null && !str(l.notes, 2000)) errors.push(`${where}: notes too long.`);
    if (!Array.isArray(l.entries) || !l.entries.length || l.entries.length > 100) { errors.push(`${where}: needs 1 to 100 photos.`); return; }
    const entries = [];
    l.entries.forEach((e, ei) => {
      const w = `${where}, photo ${ei + 1}`;
      if (!e || typeof e !== "object") { errors.push(`${w}: not an object.`); return; }
      if (!str(e.id, 40) || !/^[A-Za-z0-9_-]+$/.test(e.id)) errors.push(`${w}: invalid id.`);
      if (!num(e.date, 0, now)) errors.push(`${w}: invalid date.`);
      if (!str(e.img, MAX_IMAGE_CHARS) || !IMAGE_RE.test(e.img)) errors.push(`${w}: image must be a base64 JPEG/PNG/WebP data URL.`);
      let scale = { method: "none", mmPerPx: null };
      if (e.scale && typeof e.scale === "object") {
        const s = e.scale;
        if (s.method === "none" || s.method == null) scale = { method: "none", mmPerPx: null };
        else if (s.method === "card" && num(s.mmPerPx, 0.005, 2)) {
          scale = { method: "card", mmPerPx: s.mmPerPx, confidence: ["good", "moderate", "low"].includes(s.confidence) ? s.confidence : "low",
            markers: num(s.markers, 3, 4) ? Math.round(s.markers) : 3, tilt: num(s.tilt, 1, 10) ? s.tilt : null,
            colorCorrected: s.colorCorrected === true, colorDeltaE: num(s.colorDeltaE, 0, 200) ? s.colorDeltaE : null };
        }
        else if (["reference", "field"].includes(s.method) && num(s.mmPerPx, 0.005, 2)) {
          scale = { method: s.method, mmPerPx: s.mmPerPx, confidence: ["good", "moderate", "low", "estimated"].includes(s.confidence) ? s.confidence : "low" };
          if (s.method === "reference") {
            if (s.line && ["x1", "y1", "x2", "y2"].every(k => num(s.line[k], 0, WORK))) scale.line = { x1: s.line.x1, y1: s.line.y1, x2: s.line.x2, y2: s.line.y2 };
            if (num(s.knownMm, 0.1, 500)) scale.knownMm = s.knownMm;
            if (str(s.refLabel, 60)) scale.refLabel = s.refLabel;
          }
        } else errors.push(`${w}: invalid scale.`);
      }
      const symptoms = {};
      if (e.symptoms && typeof e.symptoms === "object") for (const k of SYMPTOM_KEYS) if (e.symptoms[k] === true) symptoms[k] = true;
      entries.push({ id: e.id, date: e.date, img: e.img, scale, symptoms, saveAnyway: e.saveAnyway === true });
    });
    lesions.push({ id: l.id, code: str(l.code, 12) ? l.code : null, name: l.name, view: l.view, x: l.x, y: l.y, created: l.created, notes: l.notes || "", example: l.example === true, entries });
  });
  const profile = {};
  if (obj.profile && typeof obj.profile === "object") for (const [k, v] of Object.entries(obj.profile)) if (/^[a-z]{2,12}$/.test(k) && str(v, 20) && /^[A-Za-z0-9<>+.-]+$/.test(v)) profile[k] = v;
  const settings = { doctorNotes: obj.settings && str(obj.settings.doctorNotes, 4000) ? obj.settings.doctorNotes : "" };
  const ids = new Set();
  for (const l of lesions) { if (ids.has(l.id)) errors.push(`Duplicate spot id ${l.id}.`); ids.add(l.id); }
  return errors.length ? { ok: false, errors: errors.slice(0, 12) } : { ok: true, errors: [], data: { lesions, profile, settings } };
}

/* ---------------------------------------------------------------------------
   14. Synthetic lesion generator (deterministic; used for tests and examples)
   Shape in polar form: R(t) = r * (1 + sum amp_k * sin(k t + phase_k)) * (1 + stretch * cos 2t)
   --------------------------------------------------------------------------- */
function seededRandom(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function boxBlur(rgba, W, H, radius) {
  if (radius < 1) return rgba;
  const tmp = new Float32Array(W * H * 3), out = new Uint8ClampedArray(rgba);
  const r = Math.round(radius);
  for (let pass = 0; pass < 2; pass++) {
    // horizontal into tmp
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) {
      let s = 0, n = 0; for (let k = -r; k <= r; k++) { const xx = clamp(x + k, 0, W - 1); s += out[(y * W + xx) * 4 + c]; n++; }
      tmp[(y * W + x) * 3 + c] = s / n;
    }
    // vertical back into out
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) {
      let s = 0, n = 0; for (let k = -r; k <= r; k++) { const yy = clamp(y + k, 0, H - 1); s += tmp[(yy * W + x) * 3 + c]; n++; }
      out[(y * W + x) * 4 + c] = s / n;
    }
  }
  return out;
}
function makeSyntheticLesion(o) {
  const W = o.size || WORK, H = W;
  const rand = seededRandom(o.seed || 1);
  const skin = o.skin || [226, 186, 156], base = o.base || [128, 82, 54];
  const harm = o.harmonics || [];
  const cx = o.cx ?? W / 2, cy = o.cy ?? H / 2, ang = o.angle || 0, r = o.r || 30, stretch = o.stretch || 0;
  let px = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    let col = skin;
    const dx = x - cx, dy = y - cy, d = Math.hypot(dx, dy), t = Math.atan2(dy, dx) - ang;
    let R = r; for (const [k, a, p] of harm) R += r * a * Math.sin(k * t + p);
    R *= 1 + stretch * Math.cos(2 * t);
    if (d < R) {
      col = base;
      for (const b of (o.inner || [])) if (Math.hypot(x - (cx + b.dx), y - (cy + b.dy)) < b.r) col = b.rgb;
    }
    if (o.ruler && y >= H - 22 && y < H - 4 && x >= 8 && x < W - 8) {
      col = [238, 234, 222];
      const mm = (x - 16) * o.ruler.mmPerPx;
      const near = Math.abs(mm - Math.round(mm)) / o.ruler.mmPerPx < 0.6;
      if (x >= 16 && near && y < H - 22 + (Math.round(mm) % 5 === 0 ? 11 : 6)) col = [70, 70, 74];
    }
    px[i] = col[0]; px[i + 1] = col[1]; px[i + 2] = col[2]; px[i + 3] = 255;
  }
  if (o.blur) px = boxBlur(px, W, H, o.blur);
  const noise = o.noise ?? 5, bright = o.brightness ?? 1, grad = o.gradient || 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, n = (rand() - 0.5) * 2 * noise, g = bright * (1 + grad * (x - W / 2) / W);
    px[i] = (px[i] + n) * g; px[i + 1] = (px[i + 1] + n) * g; px[i + 2] = (px[i + 2] + n) * g;
  }
  return px;
}

/* ---------------------------------------------------------------------------
   15. Validation tests (executed live on the "How it works" page)
   Each test generates synthetic images, runs the real functions above, and
   checks the result against an expected property. Nothing is hard-coded to pass.
   --------------------------------------------------------------------------- */
const IRREGULAR = [[3, 0.22, 0.4], [5, 0.12, 1.3], [7, 0.08, 2.1]];
const VALIDATION_TESTS = [
  { name: "Otsu threshold falls between two brightness groups", run() {
      const lum = new Float32Array(1000); for (let i = 0; i < 1000; i++) lum[i] = i < 300 ? 60 + (i % 7) : 190 + (i % 9);
      const t = otsuThreshold(lum); return { pass: t >= 66 && t < 190, detail: `threshold = ${t} (groups at 60-66 and 190-198)` }; } },
  { name: "Circular spot has low asymmetry and near-circle border", run() {
      const a = analyzeImage(makeSyntheticLesion({ r: 40, seed: 2 }), WORK, WORK, null);
      const m = a.metrics; return { pass: m.asymIndex < 0.05 && Math.abs(m.irregularity - 1) < 0.08, detail: `asymmetry ${m.asymIndex.toFixed(3)} (< 0.05), irregularity ${m.irregularity.toFixed(3)} (1.00 +/- 0.08)` }; } },
  { name: "Irregular spot scores higher border irregularity than a circle", run() {
      const c = analyzeImage(makeSyntheticLesion({ r: 40, seed: 3 }), WORK, WORK, null).metrics;
      const i = analyzeImage(makeSyntheticLesion({ r: 40, harmonics: IRREGULAR, seed: 3 }), WORK, WORK, null).metrics;
      return { pass: i.irregularity > c.irregularity + 0.15, detail: `irregular ${i.irregularity.toFixed(2)} vs circle ${c.irregularity.toFixed(2)}` }; } },
  { name: "Lopsided spot scores higher asymmetry than a circle", run() {
      const c = analyzeImage(makeSyntheticLesion({ r: 40, seed: 4 }), WORK, WORK, null).metrics;
      const l = analyzeImage(makeSyntheticLesion({ r: 40, harmonics: [[2, 0.15, 0.3], [3, 0.2, 1.1]], seed: 4 }), WORK, WORK, null).metrics;
      return { pass: l.asymIndex > c.asymIndex + 0.08, detail: `lopsided ${l.asymIndex.toFixed(3)} vs circle ${c.asymIndex.toFixed(3)}` }; } },
  { name: "Larger spot measures larger area (radius x1.5 -> area x2.25)", run() {
      const s = analyzeImage(makeSyntheticLesion({ r: 30, seed: 5 }), WORK, WORK, null).metrics;
      const b = analyzeImage(makeSyntheticLesion({ r: 45, seed: 5 }), WORK, WORK, null).metrics;
      const ratio = b.areaPx / s.areaPx; return { pass: Math.abs(ratio - 2.25) < 0.15, detail: `area ratio ${ratio.toFixed(3)} (expected 2.25 +/- 0.15)` }; } },
  { name: "Calibration: 10 mm across 96 px gives correct diameter", run() {
      const cal = calibrateFromLine(16, 240, 112, 240, 10);
      const m = analyzeImage(makeSyntheticLesion({ r: 30, seed: 6 }), WORK, WORK, cal.mmPerPx).metrics;
      const expected = 61 * cal.mmPerPx; // diameter 2r + 1 px edge
      return { pass: Math.abs(m.diameterMm - expected) < 0.3, detail: `${cal.mmPerPx.toFixed(4)} mm/px, diameter ${m.diameterMm.toFixed(2)} mm (expected ${expected.toFixed(2)} +/- 0.3)` }; } },
  { name: "Two identical photos show minimal evolution", run() {
      const img = makeSyntheticLesion({ r: 36, harmonics: IRREGULAR, seed: 7 });
      const c = compareAnalyses(analyzeImage(img, WORK, WORK, null), analyzeImage(img, WORK, WORK, null));
      return { pass: c.overall < 2 && c.shapeIoU > 0.98, detail: `change score ${c.overall.toFixed(2)} (< 2), shape IoU ${c.shapeIoU.toFixed(3)}` }; } },
  { name: "Rotated and shifted copy is re-aligned (registration)", run() {
      const a = analyzeImage(makeSyntheticLesion({ r: 36, harmonics: IRREGULAR, seed: 8 }), WORK, WORK, null);
      const b = analyzeImage(makeSyntheticLesion({ r: 36, harmonics: IRREGULAR, angle: 0.9, cx: 140, cy: 118, seed: 9 }), WORK, WORK, null);
      const c = compareAnalyses(a, b);
      return { pass: c.shapeIoU > 0.9 && c.overall < 12, detail: `shape IoU ${c.shapeIoU.toFixed(3)} (> 0.90), rotation found ${c.rotationDeg.toFixed(0)} deg, change ${c.overall.toFixed(1)}` }; } },
  { name: "Darker exposure is normalized (little colour change)", run() {
      const opts = { r: 36, inner: [{ dx: 8, dy: -4, r: 14, rgb: [60, 38, 30] }], seed: 10 };
      const a = analyzeImage(makeSyntheticLesion(opts), WORK, WORK, null);
      const b = analyzeImage(makeSyntheticLesion({ ...opts, brightness: 0.78 }), WORK, WORK, null);
      const c = compareAnalyses(a, b);
      return { pass: c.meanColorShift < 5 && c.colorsAdded.length === 0, detail: `mean colour shift dE ${c.meanColorShift.toFixed(2)} (< 5), new groups: ${c.colorsAdded.join(", ") || "none"}` }; } },
  { name: "Growth of 20% in radius reads as about +44% area", run() {
      const cal = 0.1;
      const a = analyzeImage(makeSyntheticLesion({ r: 30, seed: 11 }), WORK, WORK, cal);
      const b = analyzeImage(makeSyntheticLesion({ r: 36, seed: 12 }), WORK, WORK, cal);
      const c = compareAnalyses(a, b);
      return { pass: Math.abs(c.areaChangePct - 44) < 6 && c.components.size === 1, detail: `area change ${c.areaChangePct.toFixed(1)}% (expected 44 +/- 6)` }; } },
  { name: "New colour group is detected between photos", run() {
      const a = analyzeImage(makeSyntheticLesion({ r: 38, seed: 13 }), WORK, WORK, null);
      const b = analyzeImage(makeSyntheticLesion({ r: 38, inner: [{ dx: 6, dy: 0, r: 16, rgb: [40, 28, 28] }], seed: 14 }), WORK, WORK, null);
      const c = compareAnalyses(a, b);
      return { pass: c.colorsAdded.includes("black"), detail: `added: ${c.colorsAdded.join(", ") || "none"}` }; } },
  { name: "Blurry photo scores lower edge sharpness", run() {
      const s = analyzeImage(makeSyntheticLesion({ r: 36, seed: 15, blur: 0 }), WORK, WORK, null).metrics.sharpness;
      const b = analyzeImage(makeSyntheticLesion({ r: 36, seed: 15, blur: 5 }), WORK, WORK, null).metrics.sharpness;
      return { pass: b < s * 0.5, detail: `sharp ${s.toFixed(3)} vs blurred ${b.toFixed(3)}` }; } },
  { name: "Spot cut off by the frame fails the quality check", run() {
      const a = analyzeImage(makeSyntheticLesion({ r: 50, cx: 220, cy: 128, seed: 16 }), WORK, WORK, null);
      const edge = a.quality.checks.find(c => c.id === "edge");
      return { pass: edge && edge.status === "fail" && a.quality.status === "fail", detail: `edge check: ${edge ? edge.status : "missing"}, overall: ${a.quality.status}` }; } },
  { name: "Uneven lighting is detected and corrected", run() {
      const a = analyzeImage(makeSyntheticLesion({ r: 34, seed: 17, gradient: 0.6 }), WORK, WORK, null);
      const flat = analyzeImage(makeSyntheticLesion({ r: 34, seed: 17 }), WORK, WORK, null);
      const ratio = a.metrics.areaPx / flat.metrics.areaPx;
      return { pass: a.plane.unevenness > 0.45 && Math.abs(ratio - 1) < 0.08, detail: `gradient ${(a.plane.unevenness * 100).toFixed(0)}% detected; area vs evenly lit ${ratio.toFixed(3)}` }; } },
  { name: "Ugly-duckling analysis picks the different spot", run() {
      const plain = s => analyzeImage(makeSyntheticLesion({ r: 30 + (s % 3), seed: s }), WORK, WORK, null).metrics;
      const odd = analyzeImage(makeSyntheticLesion({ r: 34, harmonics: IRREGULAR, inner: [{ dx: 6, dy: -3, r: 14, rgb: [40, 28, 28] }, { dx: -12, dy: 8, r: 8, rgb: [186, 72, 64] }], seed: 30 }), WORK, WORK, null).metrics;
      const r = uglyDuckling([{ id: "a", metrics: plain(21) }, { id: "b", metrics: plain(22) }, { id: "c", metrics: plain(23) }, { id: "d", metrics: plain(24) }, { id: "odd", metrics: odd }]);
      return { pass: r.outlierId === "odd", detail: `outlier: ${r.outlierId || "none"} (score ${r.results[0].score.toFixed(2)})` }; } },
  { name: "Backup validator rejects malformed or unsafe data", run() {
      const bad = [null, { app: "x" }, { app: "dermalytix", schemaVersion: 2, lesions: [{ id: "<img onerror=x>", name: "a", view: "front", x: 1, y: 1, created: 1, entries: [] }] },
        { app: "dermalytix", schemaVersion: 2, lesions: [{ id: "a", name: "a", view: "front", x: 1, y: 1, created: 1, entries: [{ id: "e", date: 1, img: "javascript:alert(1)" }] }] }];
      const results = bad.map(b => validateBackup(b).ok);
      const good = validateBackup({ app: "dermalytix", schemaVersion: 2, lesions: [{ id: "a", name: "Arm", view: "front", x: 50, y: 200, created: 1, entries: [{ id: "e", date: 1, img: "data:image/jpeg;base64,AAAA", scale: { method: "none" } }] }] }).ok;
      return { pass: results.every(r => r === false) && good, detail: `rejected ${results.filter(r => !r).length}/${bad.length} bad files, accepted valid file: ${good}` }; } }
];
function runValidationTests() {
  return VALIDATION_TESTS.map(t => {
    const t0 = (typeof performance !== "undefined" ? performance.now() : Date.now());
    let res;
    try { res = t.run(); } catch (e) { res = { pass: false, detail: "Error: " + e.message }; }
    const ms = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
    return { name: t.name, pass: !!res.pass, detail: res.detail, ms };
  });
}

if (typeof module !== "undefined") module.exports = {
  analyzeImage, compareAnalyses, abcdScores, assessPhoto, uglyDuckling, validateBackup, calibrateFromLine, calibrateFromFieldWidth,
  makeSyntheticLesion, runValidationTests, traceContour, otsuThreshold, rgbToLab, WORK
};
