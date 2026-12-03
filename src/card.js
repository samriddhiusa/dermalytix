"use strict";
/* =============================================================================
   Dermalytix calibration card
   -----------------------------------------------------------------------------
   A printed 50 x 50 mm card with a 24 mm square window that is placed over the
   spot. Four black-and-white corner markers let the app find the card; colour
   patches let it correct the photo's colours. Pure functions only.

   Pipeline (detectCard + processCardPhoto):
     1. Adaptive threshold      dark pixels compared with their local average
     2. Connected components    candidate dark blobs
     3. Quadrilateral fit       convex hull -> 4 extreme corners
     4. Marker decoding         read the 5x5 cell grid, match one of 4 codes
     5. Homography (DLT)        least-squares map from card millimetres to pixels
     6. Rectification           resample the window into a flat, top-down view
     7. Colour correction       least-squares 3x4 matrix from the colour patches
   All lengths in the card spec are millimetres. Image coordinates use the
   pixel-edge convention: pixel i covers [i, i+1], its centre is i + 0.5.
   ============================================================================= */

const CARD = {
  version: 1,
  size: 50,                       // card is 50 x 50 mm
  window: [13, 13, 37, 37],       // window cut-out (x0, y0, x1, y1)
  rectify: [14, 14, 36, 36],      // area resampled for analysis: 1 mm inside the cut edge
  markerSize: 8,                  // each marker is 8 x 8 mm = 5 x 5 cells of 1.6 mm
  // Inner 3x3 bits (row-major, 1 = black) for the TL, TR, BR, BL markers.
  // Chosen so that every rotation of every code differs from every other in >= 4 cells.
  markers: [
    { name: "TL", x: 2,  y: 2,  code: [1,0,1, 0,1,1, 0,0,1] },
    { name: "TR", x: 40, y: 2,  code: [0,1,1, 1,0,0, 0,1,1] },
    { name: "BR", x: 40, y: 40, code: [0,1,1, 0,1,1, 0,1,0] },
    { name: "BL", x: 2,  y: 40, code: [0,0,1, 1,1,0, 0,0,0] }
  ],
  // Colour patches: printed sRGB values ("nominal") and where they sit (mm).
  patches: [
    { name: "light gray", rgb: [200, 200, 200], x: 12.0, y: 3.5, w: 4, h: 5.5 },
    { name: "mid gray",   rgb: [128, 128, 128], x: 16.4, y: 3.5, w: 4, h: 5.5 },
    { name: "dark gray",  rgb: [64, 64, 64],    x: 20.8, y: 3.5, w: 4, h: 5.5 },
    { name: "skin",       rgb: [226, 184, 152], x: 25.2, y: 3.5, w: 4, h: 5.5 },
    { name: "tan",        rgb: [176, 122, 88],  x: 29.6, y: 3.5, w: 4, h: 5.5 },
    { name: "brown",      rgb: [100, 62, 42],   x: 34.0, y: 3.5, w: 4, h: 5.5 }
  ],
  paperPoints: [[17, 11], [25, 11], [33, 11], [6, 25], [44, 25], [25, 41]], // plain paper (white)
  checkLine: { x0: 12.5, x1: 37.5, y: 44, mm: 25 }                        // printed length check
};
const CARD_CELL = CARD.markerSize / 5;
const RECTIFY_SIZE = WORK;                                              // rectified window = 256 x 256 px
const CARD_MM_PER_PX = (CARD.rectify[2] - CARD.rectify[0]) / RECTIFY_SIZE;

// Colour that a perfectly printed patch should show after correction. Paper is not pure white
// and ink is not pure black, so nominal 255 -> 237 and 0 -> 18. Every photo is corrected to these
// same targets, so photos taken with the same card stay consistent even if a printer is a little off.
const cardTarget = n => 18 + n * 0.86;

/* What the card looks like at (x, y) mm: nominal printed RGB, or null for the window / outside. */
function cardInkAt(x, y) {
  if (x < 0 || y < 0 || x >= CARD.size || y >= CARD.size) return null;
  const [wx0, wy0, wx1, wy1] = CARD.window;
  if (x >= wx0 && x < wx1 && y >= wy0 && y < wy1) return null;
  for (const m of CARD.markers) {
    if (x >= m.x && x < m.x + CARD.markerSize && y >= m.y && y < m.y + CARD.markerSize) {
      const j = Math.floor((x - m.x) / CARD_CELL), i = Math.floor((y - m.y) / CARD_CELL);
      const black = i === 0 || i === 4 || j === 0 || j === 4 || m.code[(i - 1) * 3 + (j - 1)] === 1;
      return black ? [0, 0, 0] : [255, 255, 255];
    }
  }
  for (const p of CARD.patches) if (x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h) return p.rgb;
  const c = CARD.checkLine;
  if (x >= c.x0 && x <= c.x1 && Math.abs(y - c.y) < 0.2) return [0, 0, 0];
  return [255, 255, 255];
}

/* ---------------------------------------------------------------------------
   Linear algebra: n x n solve, 3x3 helpers, homography
   --------------------------------------------------------------------------- */
// Gaussian elimination with partial pivoting. A is n x n (array of rows), b length n.
function solveN(A, b) {
  const n = b.length, M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      if (f) for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}
const mat3mul = (A, B) => [0, 1, 2].map(i => [0, 1, 2].map(j => A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j]));
function mat3inv(m) {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-15) return null;
  return [[A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
          [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
          [C / det, -(a * h - b * g) / det, (a * e - b * d) / det]];
}
// Apply a homography to a point: [u, v] = (H [x, y, 1]) / w
function applyH(H, x, y) {
  const w = H[2][0] * x + H[2][1] * y + H[2][2];
  return [(H[0][0] * x + H[0][1] * y + H[0][2]) / w, (H[1][0] * x + H[1][1] * y + H[1][2]) / w];
}

/* Homography by the normalised Direct Linear Transform.
   A homography is the 3x3 matrix that maps points on one plane to another seen in perspective:
       [u v 1]^T ~ H [x y 1]^T.  Fixing H33 = 1, each point pair gives two linear equations
       u = (h11 x + h12 y + h13) / (h31 x + h32 y + 1)   ->  h11 x + h12 y + h13 - u h31 x - u h32 y = u
   With 4 or more pairs we solve the 8 unknowns by least squares (normal equations). Points are first
   shifted and scaled (Hartley normalisation) so the numbers are well conditioned. */
function fitHomography(src, dst) {
  if (src.length < 4 || src.length !== dst.length) return null;
  const norm = pts => {
    const n = pts.length; let mx = 0, my = 0;
    for (const [x, y] of pts) { mx += x; my += y; }
    mx /= n; my /= n;
    let d = 0; for (const [x, y] of pts) d += Math.hypot(x - mx, y - my);
    const s = Math.SQRT2 / Math.max(1e-9, d / n);
    return [[s, 0, -s * mx], [0, s, -s * my], [0, 0, 1]];
  };
  const Ts = norm(src), Td = norm(dst);
  const AtA = Array.from({ length: 8 }, () => new Array(8).fill(0)), Atb = new Array(8).fill(0);
  const addRow = (row, rhs) => { for (let i = 0; i < 8; i++) { Atb[i] += row[i] * rhs; for (let j = 0; j < 8; j++) AtA[i][j] += row[i] * row[j]; } };
  for (let k = 0; k < src.length; k++) {
    const [x, y] = applyH(Ts, src[k][0], src[k][1]), [u, v] = applyH(Td, dst[k][0], dst[k][1]);
    addRow([x, y, 1, 0, 0, 0, -u * x, -u * y], u);
    addRow([0, 0, 0, x, y, 1, -v * x, -v * y], v);
  }
  const h = solveN(AtA, Atb);
  if (!h) return null;
  const Hn = [[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], 1]];
  const TdInv = mat3inv(Td); if (!TdInv) return null;
  const H = mat3mul(TdInv, mat3mul(Hn, Ts));
  return H.map(r => r.map(v => v / H[2][2]));
}

/* ---------------------------------------------------------------------------
   Image sampling
   --------------------------------------------------------------------------- */
function toGray(rgba, W, H) {
  const g = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) g[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
  return g;
}
// Bilinear sample of a single-channel image at continuous (x, y), pixel-edge convention.
function sampleGray(g, W, H, x, y) {
  const fx = clamp(x - 0.5, 0, W - 1.001), fy = clamp(y - 0.5, 0, H - 1.001);
  const x0 = fx | 0, y0 = fy | 0, ax = fx - x0, ay = fy - y0, i = y0 * W + x0;
  return (g[i] * (1 - ax) + g[i + 1] * ax) * (1 - ay) + (g[i + W] * (1 - ax) + g[i + W + 1] * ax) * ay;
}
function sampleRGB(rgba, W, H, x, y, out) {
  const fx = clamp(x - 0.5, 0, W - 1.001), fy = clamp(y - 0.5, 0, H - 1.001);
  const x0 = fx | 0, y0 = fy | 0, ax = fx - x0, ay = fy - y0;
  const i00 = (y0 * W + x0) * 4, i10 = i00 + 4, i01 = i00 + W * 4, i11 = i01 + 4;
  for (let c = 0; c < 3; c++)
    out[c] = (rgba[i00 + c] * (1 - ax) + rgba[i10 + c] * ax) * (1 - ay) + (rgba[i01 + c] * (1 - ax) + rgba[i11 + c] * ax) * ay;
  return out;
}

/* ---------------------------------------------------------------------------
   Step 1-3: find dark quadrilaterals
   Adaptive threshold: a pixel is "dark" if it is below 80% of the average brightness in the
   square window around it. The window average comes from an integral image (summed-area table),
   so each average costs four lookups however big the window is.
   --------------------------------------------------------------------------- */
function adaptiveDark(g, W, H, win, ratio) {
  const I = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) { let row = 0; for (let x = 0; x < W; x++) { row += g[y * W + x]; I[(y + 1) * (W + 1) + x + 1] = I[y * (W + 1) + x + 1] + row; } }
  const r = win >> 1, dark = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(H, y + r + 1);
    for (let x = 0; x < W; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(W, x + r + 1);
      const sum = I[y1 * (W + 1) + x1] - I[y0 * (W + 1) + x1] - I[y1 * (W + 1) + x0] + I[y0 * (W + 1) + x0];
      if (g[y * W + x] < ratio * sum / ((x1 - x0) * (y1 - y0))) dark[y * W + x] = 1;
    }
  }
  return dark;
}
const polyArea = P => { let a = 0; for (let i = 0; i < P.length; i++) { const p = P[i], q = P[(i + 1) % P.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; };

/* From a convex hull, pick the 4 points that best describe a quadrilateral:
   the point farthest from the centre, the point farthest from that one (the opposite corner),
   then on each side of that diagonal the point farthest from it. */
function hullToQuad(hull) {
  if (hull.length < 4) return null;
  let cx = 0, cy = 0; for (const [x, y] of hull) { cx += x; cy += y; } cx /= hull.length; cy /= hull.length;
  const far = (from, pts) => pts.reduce((b, p) => Math.hypot(p[0] - from[0], p[1] - from[1]) > Math.hypot(b[0] - from[0], b[1] - from[1]) ? p : b);
  const p0 = far([cx, cy], hull), p2 = far(p0, hull);
  const dx = p2[0] - p0[0], dy = p2[1] - p0[1], L = Math.hypot(dx, dy);
  if (L < 1) return null;
  let p1 = null, p3 = null, d1 = 0, d3 = 0;
  for (const p of hull) {
    const d = ((p[0] - p0[0]) * dy - (p[1] - p0[1]) * dx) / L;
    if (d > d1) { d1 = d; p1 = p; } if (-d > d3) { d3 = -d; p3 = p; }
  }
  if (!p1 || !p3 || d1 < L * 0.2 || d3 < L * 0.2) return null;
  const q = [p0, p1, p2, p3];
  return polyArea(q) < 0 ? [p0, p3, p2, p1] : q;   // make the order clockwise on screen
}

function findQuads(g, W, H) {
  const win = Math.max(15, (Math.round(Math.max(W, H) / 12) | 1));
  const dark = adaptiveDark(g, W, H, win, 0.8);
  const N = W * H, seen = new Uint8Array(N), stack = new Int32Array(N), quads = [];
  const minArea = 60, maxArea = 0.06 * N;
  for (let s = 0; s < N; s++) {
    if (!dark[s] || seen[s]) continue;
    let sp = 0, n = 0, minY = H, maxY = 0; const pix = [];
    stack[sp++] = s; seen[s] = 1;
    while (sp) {
      const p = stack[--sp], x = p % W, y = (p / W) | 0; n++; pix.push(p);
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x > 0 && dark[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack[sp++] = p - 1; }
      if (x < W - 1 && dark[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack[sp++] = p + 1; }
      if (y > 0 && dark[p - W] && !seen[p - W]) { seen[p - W] = 1; stack[sp++] = p - W; }
      if (y < H - 1 && dark[p + W] && !seen[p + W]) { seen[p + W] = 1; stack[sp++] = p + W; }
    }
    if (n < minArea || n > maxArea) continue;
    // Row extremes, as pixel corners, give the outline points for the hull.
    const h = maxY - minY + 1, rmin = new Int32Array(h).fill(W), rmax = new Int32Array(h).fill(-1);
    for (const p of pix) { const x = p % W, r = ((p / W) | 0) - minY; if (x < rmin[r]) rmin[r] = x; if (x > rmax[r]) rmax[r] = x; }
    const pts = [];
    for (let r = 0; r < h; r++) if (rmax[r] >= 0) { const y = r + minY; pts.push([rmin[r], y], [rmin[r], y + 1], [rmax[r] + 1, y], [rmax[r] + 1, y + 1]); }
    const hull = convexHull(pts), quad = hullToQuad(hull);
    if (!quad) continue;
    const aq = polyArea(quad), ah = Math.abs(polyArea(hull));
    if (aq < 0.9 * ah) continue;                     // the shape is not a quadrilateral
    if (n / aq < 0.55 || n / aq > 0.97) continue;    // a marker is mostly, but not entirely, black
    const sides = quad.map((p, i) => Math.hypot(quad[(i + 1) % 4][0] - p[0], quad[(i + 1) % 4][1] - p[1]));
    if (Math.min(...sides) < 8 || Math.max(...sides) / Math.min(...sides) > 3) continue;
    quads.push({ quad, area: n });
  }
  return quads;
}

/* ---------------------------------------------------------------------------
   Step 4: decode a marker. Map the 5x5 cell grid onto the quadrilateral with a homography,
   average a few samples in each cell, threshold halfway between the darkest and lightest cell,
   and compare the inner 3x3 bits with the four codes for each of the 4 rotations (and the mirror
   image, in case the camera flipped the photo). Codes are >= 4 cells apart, so 1 wrong cell is
   still decoded correctly.
   --------------------------------------------------------------------------- */
const GRID_LOCAL = [[0, 0], [5, 0], [5, 5], [0, 5]];
function readMarkerCells(g, W, H, quad) {
  const Hm = fitHomography(GRID_LOCAL, quad); if (!Hm) return null;
  const v = new Array(25);
  for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) {
    let s = 0;
    for (const [dx, dy] of [[0, 0], [-0.22, -0.22], [0.22, -0.22], [-0.22, 0.22], [0.22, 0.22]]) {
      const [x, y] = applyH(Hm, j + 0.5 + dx, i + 0.5 + dy); s += sampleGray(g, W, H, x, y);
    }
    v[i * 5 + j] = s / 5;
  }
  return v;
}
function decodeMarker(g, W, H, quad) {
  let best = null;
  for (const mirror of [false, true]) for (let s = 0; s < 4; s++) {
    const base = mirror ? [quad[0], quad[3], quad[2], quad[1]] : quad;
    const q = [0, 1, 2, 3].map(k => base[(k + s) % 4]);
    const v = readMarkerCells(g, W, H, q); if (!v) continue;
    const lo = Math.min(...v), hi = Math.max(...v);
    if (hi - lo < 35) return null;
    const t = (lo + hi) / 2;
    let borderErr = 0;
    for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) if ((i === 0 || i === 4 || j === 0 || j === 4) && v[i * 5 + j] >= t) borderErr++;
    if (borderErr > 1) return null;
    const bits = []; for (let i = 1; i < 4; i++) for (let j = 1; j < 4; j++) bits.push(v[i * 5 + j] < t ? 1 : 0);
    CARD.markers.forEach((m, id) => {
      const d = m.code.reduce((a, b, k) => a + (b !== bits[k]), 0);
      if (!best || d < best.dist) best = { id, quad: q, dist: d, mirror, contrast: hi - lo };
    });
  }
  return best && best.dist <= 1 ? best : null;
}

/* ---------------------------------------------------------------------------
   Step 5: find the card. Returns the homography from card millimetres to image pixels.
   --------------------------------------------------------------------------- */
function detectCard(rgba, W, H) {
  const g = toGray(rgba, W, H);
  const found = new Map();
  for (const { quad } of findQuads(g, W, H)) {
    const m = decodeMarker(g, W, H, quad);
    if (m && (!found.has(m.id) || found.get(m.id).contrast < m.contrast)) found.set(m.id, m);
  }
  const ids = [...found.keys()].sort();
  const result = { found: false, markers: ids.map(i => CARD.markers[i].name), markerQuads: [...found.values()].map(m => m.quad) };
  if (found.size < 3) { result.reason = found.size ? `Only ${found.size} of 4 card markers were found. Keep all four corners of the card visible.` : "No calibration card was found in this photo."; return result; }
  const src = [], dst = [];
  for (const [id, m] of found) {
    const mk = CARD.markers[id], s = CARD.markerSize;
    [[mk.x, mk.y], [mk.x + s, mk.y], [mk.x + s, mk.y + s], [mk.x, mk.y + s]].forEach((p, k) => { src.push(p); dst.push(m.quad[k]); });
  }
  const Hc = fitHomography(src, dst);
  if (!Hc) { result.reason = "The card markers could not be combined into one card."; return result; }
  let se = 0; src.forEach((p, k) => { const [u, v] = applyH(Hc, p[0], p[1]); se += (u - dst[k][0]) ** 2 + (v - dst[k][1]) ** 2; });
  const rms = Math.sqrt(se / src.length);
  const corners = [[0, 0], [CARD.size, 0], [CARD.size, CARD.size], [0, CARD.size]].map(p => applyH(Hc, p[0], p[1]));
  const sides = corners.map((p, i) => Math.hypot(corners[(i + 1) % 4][0] - p[0], corners[(i + 1) % 4][1] - p[1]));
  const pxPerMm = sides.reduce((a, b) => a + b, 0) / 4 / CARD.size;
  if (rms > 0.4 * pxPerMm) { result.reason = "The card was found but its markers do not line up. Lay the card flat and retake the photo."; return result; }
  // Local scale at the window centre (pixels per mm), from the homography's derivative.
  const c = CARD.size / 2, p0 = applyH(Hc, c, c), px = applyH(Hc, c + 1, c), py = applyH(Hc, c, c + 1);
  const winCorners = [[CARD.window[0], CARD.window[1]], [CARD.window[2], CARD.window[1]], [CARD.window[2], CARD.window[3]], [CARD.window[0], CARD.window[3]]].map(p => applyH(Hc, p[0], p[1]));
  Object.assign(result, {
    found: true, H: Hc, rmsPx: rms, corners, windowCorners: winCorners,
    tilt: Math.max(...sides) / Math.min(...sides),
    pxPerMmAtWindow: (Math.hypot(px[0] - p0[0], px[1] - p0[1]) + Math.hypot(py[0] - p0[0], py[1] - p0[1])) / 2,
    windowInside: winCorners.every(([x, y]) => x >= 0 && y >= 0 && x <= W && y <= H),
    mirrored: [...found.values()].some(m => m.mirror)
  });
  return result;
}

/* Detection runs on a downscaled copy of the photo for speed; this maps its result back to the
   full-size photo (all image coordinates multiply by k, so H becomes diag(k, k, 1) * H). */
function scaleDetection(det, k, W, H) {
  if (!det.found) return det;
  const sp = p => [p[0] * k, p[1] * k];
  const Hk = [det.H[0].map(v => v * k), det.H[1].map(v => v * k), det.H[2].slice()];
  const winCorners = det.windowCorners.map(sp);
  return { ...det, H: Hk, corners: det.corners.map(sp), windowCorners: winCorners, markerQuads: det.markerQuads.map(q => q.map(sp)),
    rmsPx: det.rmsPx * k, pxPerMmAtWindow: det.pxPerMmAtWindow * k,
    windowInside: winCorners.every(([x, y]) => x >= 0 && y >= 0 && x <= W && y <= H) };
}

/* ---------------------------------------------------------------------------
   Step 6: rectification. For each output pixel, find its position on the card in mm,
   map it into the photo with the homography, and sample there (bilinear). The result is a
   flat, top-down, correctly oriented view of the window at a fixed scale.
   --------------------------------------------------------------------------- */
function rectifyWindow(rgba, W, H, Hc, size) {
  const n = size || RECTIFY_SIZE, out = new Uint8ClampedArray(n * n * 4), rgb = [0, 0, 0];
  const [x0, y0, x1, y1] = CARD.rectify;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const [x, y] = applyH(Hc, x0 + (j + 0.5) / n * (x1 - x0), y0 + (i + 0.5) / n * (y1 - y0));
    sampleRGB(rgba, W, H, x, y, rgb);
    const k = (i * n + j) * 4; out[k] = rgb[0]; out[k + 1] = rgb[1]; out[k + 2] = rgb[2]; out[k + 3] = 255;
  }
  return out;
}

/* ---------------------------------------------------------------------------
   Step 7: colour correction.
   Sample each patch (a 7x7 grid inside it), plain paper, and black marker cells. Then, for each
   output channel, fit  target = a*R + b*G + c*B + d  by least squares over all samples.
   A small penalty keeps the cross-channel terms near zero (ridge regression), because the
   patches are mostly neutral and could otherwise let those terms grow wildly.
   --------------------------------------------------------------------------- */
function sampleRegion(rgba, W, H, Hc, x, y, w, h) {
  const rgb = [0, 0, 0], acc = [0, 0, 0], sq = [0, 0, 0]; let n = 0, clipped = 0;
  for (let a = 0; a < 7; a++) for (let b = 0; b < 7; b++) {
    const [u, v] = applyH(Hc, x + w * (0.2 + 0.6 * b / 6), y + h * (0.2 + 0.6 * a / 6));
    sampleRGB(rgba, W, H, u, v, rgb);
    for (let c = 0; c < 3; c++) { acc[c] += rgb[c]; sq[c] += rgb[c] * rgb[c]; }
    if (Math.max(...rgb) >= 252) clipped++; n++;
  }
  const mean = acc.map(s => s / n), sd = sq.map((s, c) => Math.sqrt(Math.max(0, s / n - mean[c] ** 2)));
  return { mean, sd: Math.max(...sd), clipped: clipped / n };
}
function cardColorSamples(rgba, W, H, Hc) {
  const S = [];
  for (const p of CARD.patches) S.push({ name: p.name, ...sampleRegion(rgba, W, H, Hc, p.x, p.y, p.w, p.h), target: p.rgb.map(cardTarget) });
  const paper = CARD.paperPoints.map(([x, y]) => sampleRegion(rgba, W, H, Hc, x - 0.6, y - 0.6, 1.2, 1.2));
  S.push({ name: "paper", mean: [0, 1, 2].map(c => paper.reduce((s, p) => s + p.mean[c], 0) / paper.length), sd: Math.max(...paper.map(p => p.sd)), clipped: Math.max(...paper.map(p => p.clipped)), target: [255, 255, 255].map(cardTarget) });
  const blk = CARD.markers.map(m => sampleRegion(rgba, W, H, Hc, m.x + 0.2, m.y + 0.2, CARD_CELL - 0.4, CARD_CELL - 0.4));
  S.push({ name: "black", mean: [0, 1, 2].map(c => blk.reduce((s, p) => s + p.mean[c], 0) / blk.length), sd: Math.max(...blk.map(p => p.sd)), clipped: 0, target: [0, 0, 0].map(cardTarget) });
  return S;
}
function fitColorCorrection(samples) {
  const lambda = 0.3 * 255, M = [];
  for (let c = 0; c < 3; c++) {
    const AtA = Array.from({ length: 4 }, () => new Array(4).fill(0)), Atb = new Array(4).fill(0);
    const add = (row, rhs) => { for (let i = 0; i < 4; i++) { Atb[i] += row[i] * rhs; for (let j = 0; j < 4; j++) AtA[i][j] += row[i] * row[j]; } };
    for (const s of samples) add([s.mean[0], s.mean[1], s.mean[2], 1], s.target[c]);
    for (let k = 0; k < 3; k++) if (k !== c) { const row = [0, 0, 0, 0]; row[k] = lambda; add(row, 0); }   // ridge on cross terms
    const sol = solveN(AtA, Atb); if (!sol) return null;
    M.push(sol);
  }
  return M;   // M[c] = [a, b, c, d] for output channel c
}
function applyColorMatrix(M, rgba) {
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    for (let c = 0; c < 3; c++) out[i + c] = M[c][0] * r + M[c][1] * g + M[c][2] * b + M[c][3];
    out[i + 3] = 255;
  }
  return out;
}
const applyColorToPixel = (M, p) => [0, 1, 2].map(c => clamp(M[c][0] * p[0] + M[c][1] * p[1] + M[c][2] * p[2] + M[c][3], 0, 255));
const meanDeltaE = (pairs) => pairs.reduce((s, [a, b]) => s + deltaE(rgbToLab(...a), rgbToLab(...b)), 0) / pairs.length;

/* ---------------------------------------------------------------------------
   Everything together, with quality checks. Returns the rectified (and, if asked, colour-corrected)
   256 x 256 window ready for analyzeImage, plus the scale, the checks and the numbers behind them.
   --------------------------------------------------------------------------- */
function processCardPhoto(rgba, W, H, opts) {
  const o = opts || {};
  const det = o.detection || detectCard(rgba, W, H);
  if (!det.found) return { ok: false, detection: det, reason: det.reason };
  const checks = [];
  const add = (id, label, status, value, detail) => checks.push({ id, label, status, value, detail });
  add("markers", "Card markers found", det.markers.length === 4 ? "pass" : "warn", `${det.markers.length} of 4`,
    det.markers.length === 4 ? "All four corner markers were decoded." : "One marker is hidden. The card was still located from the other three, but keep all corners visible when you can.");
  add("window", "Window fully in the photo", det.windowInside ? "pass" : "fail", det.windowInside ? "visible" : "cut off",
    det.windowInside ? "The whole window is inside the photo." : "Part of the card window is outside the photo. Move back so the whole card is visible.");
  const tiltStatus = det.tilt < 1.3 ? "pass" : det.tilt < 1.7 ? "warn" : "fail";
  add("tilt", "Camera held flat", tiltStatus, `side ratio ${det.tilt.toFixed(2)}`,
    tiltStatus === "pass" ? "The camera was roughly parallel to the card; perspective was corrected." : "The camera was tilted. Perspective was corrected, but hold the phone parallel to the skin for best accuracy.");
  const resStatus = det.pxPerMmAtWindow >= 6 ? "pass" : det.pxPerMmAtWindow >= 4 ? "warn" : "fail";
  add("resolution", "Close enough", resStatus, `${det.pxPerMmAtWindow.toFixed(1)} px/mm`,
    resStatus === "pass" ? "There are enough pixels per millimetre to measure the spot." : "The card is small in the photo. Move the camera closer (but keep the whole card in view).");
  const fitStatus = det.rmsPx < 0.2 * det.pxPerMmAtWindow ? "pass" : "warn";
  add("fit", "Markers line up", fitStatus, `${det.rmsPx.toFixed(2)} px error`,
    fitStatus === "pass" ? "The four markers agree on the card's position." : "The markers disagree slightly. Make sure the card lies flat.");

  const samples = cardColorSamples(rgba, W, H, det.H);
  const glare = samples.some(s => s.name !== "black" && s.name !== "paper" && s.sd > 22);
  add("glare", "No glare on the patches", glare ? "warn" : "pass", glare ? "uneven" : "clear",
    glare ? "Light is reflecting off a colour patch, so colour correction is less reliable. Tilt the phone slightly or turn off the flash." : "The colour patches are evenly lit.");
  const paper = samples.find(s => s.name === "paper"), blown = paper.clipped > 0.2;
  add("exposure", "Card not overexposed", blown ? "warn" : "pass", `${Math.round(paper.clipped * 100)}% white clipped`,
    blown ? "The card's white paper is at full brightness, so the brightest colours can't be matched exactly. Use slightly softer light." : "The white paper is below full brightness.");
  const M = fitColorCorrection(samples);
  const before = meanDeltaE(samples.map(s => [s.mean, s.target]));
  const after = M ? meanDeltaE(samples.map(s => [applyColorToPixel(M, s.mean), s.target])) : null;
  const colorOk = M && after < 8;
  add("color", "Colour correction", colorOk ? "pass" : "warn", M ? `ΔE ${before.toFixed(1)} → ${after.toFixed(1)}` : "failed",
    colorOk ? "Photo colours were matched to the card's reference patches." : "The colour patches could not be matched well; colours were left uncorrected.");

  let rect = rectifyWindow(rgba, W, H, det.H, RECTIFY_SIZE);
  const useColor = o.colorCorrect !== false && colorOk;
  if (useColor) rect = applyColorMatrix(M, rect);
  const fails = checks.filter(c => c.status === "fail").length, warns = checks.filter(c => c.status === "warn").length;
  return {
    ok: !fails, detection: det, checks, rectified: rect, colorMatrix: M, colorCorrected: useColor,
    deltaEBefore: before, deltaEAfter: after, samples,
    mmPerPx: CARD_MM_PER_PX,
    confidence: fails ? "low" : warns ? "moderate" : "good"
  };
}

/* ---------------------------------------------------------------------------
   Printable card (SVG in millimetres; prints at actual size).
   --------------------------------------------------------------------------- */
function cardSVG(opts) {
  const o = opts || {}, s = CARD.size, parts = [];
  parts.push(`<rect x="0" y="0" width="${s}" height="${s}" fill="#ffffff" stroke="#b9c2cc" stroke-width="0.15"/>`);
  for (const m of CARD.markers) for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) {
    const black = i === 0 || i === 4 || j === 0 || j === 4 || m.code[(i - 1) * 3 + (j - 1)] === 1;
    if (black) parts.push(`<rect x="${(m.x + j * CARD_CELL).toFixed(2)}" y="${(m.y + i * CARD_CELL).toFixed(2)}" width="${(CARD_CELL + 0.02).toFixed(2)}" height="${(CARD_CELL + 0.02).toFixed(2)}" fill="#000000"/>`);
  }
  for (const p of CARD.patches) parts.push(`<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" fill="rgb(${p.rgb.join(",")})"/>`);
  const [wx0, wy0, wx1, wy1] = CARD.window;
  parts.push(`<rect x="${wx0}" y="${wy0}" width="${wx1 - wx0}" height="${wy1 - wy0}" fill="${o.windowFill || "#ffffff"}" stroke="#7c8794" stroke-width="0.2" stroke-dasharray="1 0.7"/>`);
  if (!o.noWindowText) parts.push(`<text x="25" y="24" font-size="2.6" text-anchor="middle" fill="#9aa4ae" font-family="Arial, sans-serif">CUT OUT</text><text x="25" y="27.4" font-size="1.9" text-anchor="middle" fill="#9aa4ae" font-family="Arial, sans-serif">place window over the spot</text>`);
  const c = CARD.checkLine;
  parts.push(`<rect x="${c.x0}" y="${c.y - 0.2}" width="${c.x1 - c.x0}" height="0.4" fill="#000000"/>`);
  for (let t = 0; t <= c.mm; t += 5) parts.push(`<rect x="${(c.x0 + t - 0.1).toFixed(2)}" y="${c.y - 1}" width="0.2" height="1" fill="#000000"/>`);
  parts.push(`<text x="25" y="47.6" font-size="2.1" text-anchor="middle" fill="#2c3540" font-family="Arial, sans-serif">line = ${c.mm} mm at 100%</text>`);
  parts.push(`<text x="7.4" y="25" font-size="2.2" text-anchor="middle" fill="#2c3540" font-family="Arial, sans-serif" font-weight="700" transform="rotate(-90 7.4 25)">DERMALYTIX</text>`);
  parts.push(`<text x="43.2" y="25" font-size="1.8" text-anchor="middle" fill="#55606c" font-family="Arial, sans-serif" transform="rotate(90 43.2 25)">calibration card v${CARD.version}</text>`);
  const w = o.widthMm ? `width="${o.widthMm}mm" height="${o.widthMm}mm"` : (o.px ? `width="${o.px}" height="${o.px}"` : "");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${s} ${s}" ${w} role="img" aria-label="Dermalytix calibration card: four corner markers, six colour patches, a window to cut out, and a 25 mm check line">${parts.join("")}</svg>`;
}

/* ---------------------------------------------------------------------------
   Synthetic card photo (for tests). Renders the card through a known homography under a
   given light, with a round spot of known diameter inside the window.
   --------------------------------------------------------------------------- */
function makeSyntheticCardPhoto(o) {
  const W = o.W || 720, H = o.H || 540;
  const Hc = fitHomography([[0, 0], [CARD.size, 0], [CARD.size, CARD.size], [0, CARD.size]], o.corners);
  const Hinv = mat3inv(Hc);
  const rand = seededRandom(o.seed || 1);
  const light = o.light || [1, 1, 1], expo = o.exposure ?? 1, printer = o.printer || [1, 1, 1];
  const skin = o.skin || [222, 178, 146], spot = o.spotColor || [96, 60, 42];
  const sx = o.spot ? o.spot[0] : 25, sy = o.spot ? o.spot[1] : 25, sr = o.spotDiameterMm ? o.spotDiameterMm / 2 : 3;
  const hide = o.hideMarker != null ? CARD.markers[o.hideMarker] : null;
  const out = new Uint8ClampedArray(W * H * 4), acc = [0, 0, 0];
  const SS = [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    acc[0] = acc[1] = acc[2] = 0;
    for (const [ox, oy] of SS) {
      const [mx, my] = applyH(Hinv, x + ox, y + oy);
      let ink = cardInkAt(mx, my), refl;
      if (ink && hide && mx >= hide.x - 1 && mx < hide.x + CARD.markerSize + 1 && my >= hide.y - 1 && my < hide.y + CARD.markerSize + 1) ink = null;
      if (ink) refl = ink.map((n, c) => cardTarget(n) * printer[c]);
      else refl = Math.hypot(mx - sx, my - sy) < sr ? spot : skin;
      for (let c = 0; c < 3; c++) acc[c] += refl[c];
    }
    const k = (y * W + x) * 4, n = (rand() - 0.5) * 2 * (o.noise ?? 3);
    for (let c = 0; c < 3; c++) out[k + c] = (acc[c] / 4) * light[c] * expo + n;
    out[k + 3] = 255;
  }
  return { rgba: o.blur ? boxBlur(out, W, H, o.blur) : out, W, H, H_true: Hc };
}

/* ---------------------------------------------------------------------------
   Card tests (added to the app's validation tests)
   --------------------------------------------------------------------------- */
const STRAIGHT = [[160, 70], [560, 70], [560, 470], [160, 470]];          // 8 px/mm, square on
const TILTED = [[190, 90], [585, 60], [610, 470], [150, 440]];            // perspective + slight rotation
const rot90 = q => [q[3], q[0], q[1], q[2]];
function cardPipeline(photo, opts) {
  const r = processCardPhoto(photo.rgba, photo.W, photo.H, opts);
  if (!r.ok) return { r, a: null };
  return { r, a: analyzeImage(r.rectified, RECTIFY_SIZE, RECTIFY_SIZE, r.mmPerPx) };
}
const CARD_TESTS = [
  { name: "Card markers are distinct under every rotation", run() {
      const rots = c => { const out = [c]; for (let k = 0; k < 3; k++) { const p = out[out.length - 1]; out.push([6, 3, 0, 7, 4, 1, 8, 5, 2].map(i => p[i])); } return out; };
      const all = CARD.markers.flatMap((m, id) => rots(m.code).map(c => ({ id, c })));
      let min = 9; for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) if (all[i].id !== all[j].id) min = Math.min(min, all[i].c.reduce((s, b, k) => s + (b !== all[j].c[k]), 0));
      return { pass: min >= 3, detail: `smallest difference between different markers: ${min} cells (need ≥ 3)` }; } },
  { name: "Homography (DLT) recovers a known perspective map", run() {
      const H0 = [[1.2, 0.15, 30], [-0.1, 0.9, 50], [0.0006, -0.0004, 1]];
      const src = [[0, 0], [50, 0], [50, 50], [0, 50], [10, 30], [40, 12]], dst = src.map(p => applyH(H0, p[0], p[1]));
      const H1 = fitHomography(src, dst); const err = Math.max(...src.map(p => { const a = applyH(H0, p[0], p[1]), b = applyH(H1, p[0], p[1]); return Math.hypot(a[0] - b[0], a[1] - b[1]); }));
      return { pass: err < 1e-6, detail: `max reprojection difference ${err.toExponential(1)} px` }; } },
  { name: "Card found in a straight-on photo, scale correct", run() {
      const ph = makeSyntheticCardPhoto({ corners: STRAIGHT, seed: 41 }); const d = detectCard(ph.rgba, ph.W, ph.H);
      return { pass: d.found && d.markers.length === 4 && Math.abs(d.pxPerMmAtWindow - 8) < 0.1, detail: d.found ? `${d.markers.length}/4 markers, ${d.pxPerMmAtWindow.toFixed(3)} px/mm (true 8.000)` : d.reason }; } },
  { name: "6.0 mm spot measures 6.0 mm through the card", run() {
      const { r, a } = cardPipeline(makeSyntheticCardPhoto({ corners: STRAIGHT, seed: 42, blur: 1 }));
      const d = a && a.metrics ? a.metrics.diameterMm : NaN;
      return { pass: Math.abs(d - 6) <= 0.3, detail: r.ok ? `measured ${d.toFixed(2)} mm (expected 6.00 ± 0.30)` : r.reason || "card checks failed" }; } },
  { name: "Tilted, rotated photo: perspective corrected", run() {
      const { r, a } = cardPipeline(makeSyntheticCardPhoto({ corners: rot90(TILTED), seed: 43, blur: 1 }));
      const d = a && a.metrics ? a.metrics.diameterMm : NaN;
      return { pass: r.ok && Math.abs(d - 6) <= 0.4 && r.detection.tilt > 1.1, detail: r.ok ? `side ratio ${r.detection.tilt.toFixed(2)}, measured ${d.toFixed(2)} mm (expected 6.00 ± 0.40)` : r.reason || "card checks failed" }; } },
  { name: "Colour correction cancels a warm, dim light", run() {
      const cool = cardPipeline(makeSyntheticCardPhoto({ corners: STRAIGHT, seed: 44, blur: 1 }));
      const warm = cardPipeline(makeSyntheticCardPhoto({ corners: STRAIGHT, seed: 45, blur: 1, light: [1.08, 0.9, 0.68], exposure: 0.82, printer: [0.97, 1, 1.03] }));
      if (!cool.a || !warm.a) return { pass: false, detail: "card not processed" };
      const shift = deltaE(cool.a.metrics.labMean, warm.a.metrics.labMean);
      return { pass: warm.r.deltaEAfter < 4 && warm.r.deltaEBefore > 10 && shift < 4, detail: `patch ΔE ${warm.r.deltaEBefore.toFixed(1)} → ${warm.r.deltaEAfter.toFixed(1)}; spot colour difference between lights ΔE ${shift.toFixed(1)} (< 4)` }; } },
  { name: "Card still found with one marker covered", run() {
      const d = detectCard(...(p => [p.rgba, p.W, p.H])(makeSyntheticCardPhoto({ corners: STRAIGHT, seed: 46, hideMarker: 2 })));
      return { pass: d.found && d.markers.length === 3, detail: d.found ? `found with ${d.markers.length} markers (${d.markers.join(", ")})` : d.reason }; } },
  { name: "No card in the photo: reported, no false detection", run() {
      const d = detectCard(makeSyntheticLesion({ size: 480, r: 70, harmonics: IRREGULAR, seed: 47 }), 480, 480);
      return { pass: !d.found, detail: d.found ? "false detection" : d.reason }; } }
];
VALIDATION_TESTS.push(...CARD_TESTS);

if (typeof module !== "undefined" && module.exports) Object.assign(module.exports, {
  CARD, CARD_MM_PER_PX, detectCard, scaleDetection, processCardPhoto, rectifyWindow, fitHomography, applyH, cardSVG, makeSyntheticCardPhoto, cardInkAt, CARD_TESTS
});
