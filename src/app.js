"use strict";
/* =============================================================================
   Dermalytix user interface
   State, storage, rendering and events. All measurements come from the pure
   functions in engine.js (analyzeImage, compareAnalyses, assessPhoto, ...).
   ============================================================================= */

const SCHEMA_VERSION = 2;
const STORAGE_KEY = "dermalytix.v2";
const LEGACY_KEY = "dermalytix.v1";
const DAY = 864e5;
// Inside an embedded preview (an iframe), printing and file downloads are usually blocked,
// so those buttons are only shown when the app is opened directly in a browser tab.
const STANDALONE = (() => { try { return window.top === window.self; } catch (e) { return false; } })();

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtDate = t => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
const fmtShort = t => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const signed = (v, d = 1, unit = "%") => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(d)}${unit}`;
const uid = () => (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "").slice(0, 12) : Math.random().toString(36).slice(2, 14));
const sleep0 = () => new Promise(r => setTimeout(r, 0));

const DISCLAIMER = "Dermalytix is an educational student prototype. It measures photos with simple image rules and cannot determine whether a spot is cancerous. Only a qualified healthcare professional can diagnose melanoma.";

/* ----------------------------------------------------------------------------
   State
   Persisted: lesions (source data only: photos, scale, symptoms, dates), profile, settings.
   Derived on every load: metrics, quality, comparisons, assessments (recomputed from photos).
   ---------------------------------------------------------------------------- */
const state = {
  lesions: [], profile: {}, settings: { doctorNotes: "" }, examples: false,
  tab: "overview", lesionId: null, entryId: null, view: "front",
  compareMode: "previous", trendMetric: "diameter",
  overlays: { base: "original", mask: false, contour: true, center: true, axes: false, asym: false, feret: true, colors: false, scale: true },
  intake: null, confirm: null, methodLesionId: null, tests: null, importPreview: null, exportText: null,
  storageError: null, loading: true
};
const runtime = { analyses: new Map(), comparisons: new Map() };

/* ----------------------------------------------------------------------------
   Persistence (localStorage, with explicit error reporting)
   ---------------------------------------------------------------------------- */
function sourceLesion(l) {
  return { id: l.id, code: l.code, name: l.name, view: l.view, x: l.x, y: l.y, created: l.created, notes: l.notes || "", example: !!l.example,
    entries: l.entries.map(e => ({ id: e.id, date: e.date, img: e.img, scale: e.scale, symptoms: e.symptoms || {}, saveAnyway: !!e.saveAnyway })) };
}
function persist() {
  const payload = JSON.stringify({ app: "dermalytix", schemaVersion: SCHEMA_VERSION, lesions: state.lesions.map(sourceLesion), profile: state.profile, settings: state.settings, examples: state.examples });
  try {
    localStorage.setItem(STORAGE_KEY, payload);
    state.storageError = null;
    return true;
  } catch (e) {
    state.storageError = e && (e.name === "QuotaExceededError" || e.code === 22)
      ? "Browser storage is full, so your latest change was not saved. Export a backup on the Privacy & data page, then delete photos you no longer need."
      : "This browser is blocking storage (for example, a private window), so changes will be lost when you close the page. Export a backup to keep your data.";
    const b = $("#storage-error"); if (b) { b.hidden = false; b.querySelector("span").textContent = state.storageError; }
    return false;
  }
}
function loadStored() {
  let raw = null, legacy = false;
  try { raw = localStorage.getItem(STORAGE_KEY); if (!raw) { raw = localStorage.getItem(LEGACY_KEY); legacy = !!raw; } }
  catch (e) { state.storageError = "This browser is blocking storage, so changes will not be kept after you close the page."; return false; }
  if (!raw) return false;
  let obj;
  try { obj = JSON.parse(raw); } catch (e) { state.storageError = "Saved data could not be read (it may be corrupted). Starting with example data; your old data is untouched in storage."; return false; }
  if (legacy) obj = migrateV1(obj);
  const v = validateBackup({ ...obj, app: "dermalytix", schemaVersion: obj.schemaVersion || 1 });
  if (!v.ok) { state.storageError = "Saved data failed validation: " + v.errors[0]; return false; }
  state.lesions = v.data.lesions; state.profile = v.data.profile; state.settings = v.data.settings; state.examples = !!obj.examples;
  assignCodes();
  return true;
}
// Version 1 stored a typed "photo width" per entry; version 2 stores an explicit scale object.
function migrateV1(obj) {
  return { schemaVersion: 1, profile: obj.profile || {}, examples: !!obj.examples, settings: {},
    lesions: (obj.lesions || []).map(l => ({ ...l, entries: (l.entries || []).map(e => ({
      id: e.id, date: e.date, img: e.img, symptoms: e.symptoms || {},
      scale: e.fieldMm ? { method: "field", mmPerPx: e.fieldMm / WORK, confidence: "estimated" } : { method: "none" } })) })) };
}
function assignCodes() {
  let n = state.lesions.reduce((m, l) => { const k = /^S-(\d+)$/.exec(l.code || ""); return k ? Math.max(m, +k[1]) : m; }, 0);
  for (const l of state.lesions) if (!/^S-\d+$/.test(l.code || "")) l.code = "S-" + String(++n).padStart(2, "0");
}

/* ----------------------------------------------------------------------------
   Image helpers
   ---------------------------------------------------------------------------- */
function loadImage(src) {
  return new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error("Image could not be decoded")); im.src = src; });
}
function newCanvas(w, h) { const c = document.createElement("canvas"); c.width = w; c.height = h || w; return c; }
async function decodeRGBA(dataUrl) {
  const img = await loadImage(dataUrl);
  const cv = newCanvas(WORK), ctx = cv.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, WORK, WORK);
  return ctx.getImageData(0, 0, WORK, WORK).data;
}
function rgbaToCanvas(rgba, W, H) {
  const cv = newCanvas(W, H || W); cv.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(rgba), W, H || W), 0, 0); return cv;
}

/* ----------------------------------------------------------------------------
   Processing: analyses are cached per photo; comparisons per photo pair
   ---------------------------------------------------------------------------- */
async function getAnalysis(entry) {
  const key = entry.id + "|" + (entry.scale && entry.scale.mmPerPx || 0);
  let a = runtime.analyses.get(key);
  if (!a) {
    const rgba = await decodeRGBA(entry.img);
    a = analyzeImage(rgba, WORK, WORK, entry.scale && entry.scale.mmPerPx || null);
    runtime.analyses.set(key, a);
  }
  return a;
}
const isReliable = e => !!(e.quality && e.quality.status !== "fail" && e.metrics);
async function getComparison(older, newer) {
  const key = older.id + ">" + newer.id + "|" + (older.scale.mmPerPx || 0) + "|" + (newer.scale.mmPerPx || 0);
  let c = runtime.comparisons.get(key);
  if (!c) { c = compareAnalyses(await getAnalysis(older), await getAnalysis(newer)); runtime.comparisons.set(key, c); }
  return c;
}
// Measure every photo of a spot and compare each reliable photo with the previous reliable photo.
async function processLesion(l) {
  l.entries.sort((a, b) => a.date - b.date);
  let prev = null;
  for (const e of l.entries) {
    const a = await getAnalysis(e);
    e.metrics = a.ok ? serializableMetrics(a) : null;
    e.quality = a.quality;
    let cmp = null;
    if (a.ok && a.quality.status !== "fail" && prev) {
      cmp = await getComparison(prev, e);
      e.comparison = { prevId: prev.id, prevDate: prev.date, ...serializableComparison(cmp) };
    } else e.comparison = null;
    e.assessment = assessPhoto(e.metrics, a.quality, cmp, e.symptoms);
    if (isReliable(e)) prev = e;
  }
}
async function processAll() {
  for (const l of state.lesions) { await processLesion(l); await sleep0(); }
}
const latestEntry = l => l.entries[l.entries.length - 1];
const reliableEntries = l => l.entries.filter(isReliable);
function lesionCategory(l) { const e = latestEntry(l); return e && e.assessment ? e.assessment.category : "unreliable"; }
const PRIORITY = { evaluate: 0, recheck: 1, unreliable: 2, routine: 3 };
const byPriority = (a, b) => PRIORITY[lesionCategory(a)] - PRIORITY[lesionCategory(b)] || a.code.localeCompare(b.code);
function nextPhotoDue(l) {
  const e = latestEntry(l); if (!e) return null;
  const gap = { routine: 30, recheck: 21, evaluate: 0, unreliable: 0 }[lesionCategory(l)];
  return e.date + gap * DAY;
}
function scaleStatus(scale) {
  if (!scale || scale.method === "none" || !scale.mmPerPx) return { key: "unavailable", label: "Unavailable", detail: "No scale in this photo, so size is not measured in millimetres." };
  if (scale.method === "card") return { key: "calibrated", label: `Calibrated with card (${scale.confidence} confidence)`, detail: `${scale.markers || 4} of 4 card markers found; perspective corrected${scale.colorCorrected ? " and colours matched to the card" : ""}.` };
  if (scale.method === "reference") return { key: "calibrated", label: `Calibrated (${scale.confidence} confidence)`, detail: `Reference line of ${(scale.linePx || lineLen(scale.line)).toFixed(0)} px across ${scale.refLabel || scale.knownMm + " mm"}.` };
  return { key: "estimated", label: "Estimated", detail: "Based on a photo width you entered, not a visible reference." };
}
const lineLen = l => l ? Math.hypot(l.x2 - l.x1, l.y2 - l.y1) : 0;
function catPill(cat) { return `<span class="pill cat-${cat}">${CATEGORY[cat] ? CATEGORY[cat].short : "Not measured"}</span>`; }

/* ----------------------------------------------------------------------------
   Example data, drawn by the engine's synthetic generator (no real photos)
   ---------------------------------------------------------------------------- */
const EX_MM_PER_PX = 10 / 96; // the example ruler: 96 px = 10 mm
const EX_IRR = [[3, 0.2, 0.4], [5, 0.1, 1.3], [7, 0.07, 2.1]];
const EXAMPLE_DEFS = [
  { name: "Left shoulder blade", view: "back", x: 66, y: 110, photos: [
    { days: 120, o: { r: 27, harmonics: [[3, 0.04, 0.2], [5, 0.02, 1]], seed: 101 } },
    { days: 62, o: { r: 28.8, harmonics: [[3, 0.06, 0.2], [5, 0.035, 1]], stretch: 0.04, angle: 0.35, cx: 134, cy: 124, brightness: 0.92, seed: 102 } },
    { days: 3, o: { r: 37, harmonics: EX_IRR, stretch: 0.08, angle: -0.4, cx: 124, cy: 130, inner: [{ dx: 8, dy: -5, r: 14, rgb: [44, 30, 28] }, { dx: -13, dy: 9, r: 10, rgb: [178, 74, 64] }], seed: 103 }, symptoms: { itches: true } } ] },
  { name: "Above right hip", view: "front", x: 78, y: 205, photos: [
    { days: 90, o: { r: 22, harmonics: [[3, 0.03, 0.5]], seed: 201 } },
    { days: 5, o: { r: 22.4, harmonics: [[3, 0.03, 0.5]], angle: 0.6, cx: 132, seed: 202, brightness: 1.03 } } ] },
  { name: "Right forearm", view: "front", x: 40, y: 190, photos: [
    { days: 30, o: { r: 18, harmonics: [[2, 0.05, 0.2]], base: [150, 104, 72], seed: 301 }, symptoms: { isNew: true } } ] },
  { name: "Upper back, center", view: "back", x: 104, y: 128, photos: [
    { days: 75, o: { r: 25, harmonics: [[4, 0.03, 0]], seed: 401 } },
    { days: 8, o: { r: 25.3, harmonics: [[4, 0.03, 0]], angle: -0.5, seed: 402, brightness: 0.95 } } ] }
];
async function seedExamples() {
  const now = Date.now();
  const cal = calibrateFromLine(16, 238, 112, 238, 10);
  state.lesions = [];
  for (const d of EXAMPLE_DEFS) {
    const l = { id: uid(), name: d.name, view: d.view, x: d.x, y: d.y, created: now - d.photos[0].days * DAY, notes: "", example: true, entries: [] };
    for (const p of d.photos) {
      const rgba = makeSyntheticLesion({ ...p.o, blur: 1, noise: 5, ruler: { mmPerPx: EX_MM_PER_PX } });
      const img = rgbaToCanvas(rgba, WORK).toDataURL("image/jpeg", 0.92);
      l.entries.push({ id: uid(), date: now - p.days * DAY, img, symptoms: p.symptoms || {},
        scale: { method: "reference", mmPerPx: cal.mmPerPx, confidence: cal.confidence, linePx: cal.linePx, line: { x1: 16, y1: 238, x2: 112, y2: 238 }, knownMm: 10, refLabel: "example ruler, 10 mm" } });
    }
    state.lesions.push(l);
  }
  state.profile = { skin: "II", hair: "blond", freckles: "some", moles: "25-50", atypical: "no", burns: "1-4", tanning: "no", personal: "no", family: "no", immune: "no", age: "under-30", example: "yes" };
  state.examples = true;
  assignCodes();
}

/* ----------------------------------------------------------------------------
   Risk profile (baseline context; never changes how a photo is measured)
   ---------------------------------------------------------------------------- */
const QUESTIONS = [
  { k: "skin", q: "How does your skin react to an hour of midday sun without sunscreen?", hint: "This is your Fitzpatrick skin type, the scale dermatologists use.", opts: [["I", "Always burns, never tans"], ["II", "Usually burns, tans a little"], ["III", "Sometimes burns, tans evenly"], ["IV", "Rarely burns, tans easily"], ["V", "Very rarely burns, deeply pigmented"], ["VI", "Never burns, darkest skin"]], pts: { I: 2, II: 1.5, III: 0.5 } },
  { k: "hair", q: "What was your natural hair color as a teenager?", opts: [["red", "Red"], ["blond", "Blond"], ["brown", "Light or dark brown"], ["black", "Black"]], pts: { red: 1.5, blond: 1 } },
  { k: "freckles", q: "Do you freckle easily?", opts: [["none", "No"], ["some", "Some"], ["many", "Many"]], pts: { many: 1, some: 0.3 } },
  { k: "moles", q: "About how many moles do you have across your whole body?", hint: "Count spots bigger than 2 mm. A rough estimate is fine.", opts: [["<25", "Fewer than 25"], ["25-50", "25 to 50"], ["50-100", "50 to 100"], [">100", "More than 100"]], pts: { "25-50": 0.5, "50-100": 1.5, ">100": 2.5 } },
  { k: "atypical", q: "Has a doctor told you that you have atypical (dysplastic) moles?", opts: [["no", "No"], ["unsure", "Not sure"], ["yes", "Yes"]], pts: { yes: 2 } },
  { k: "burns", q: "How many blistering sunburns have you had in your life?", opts: [["0", "None"], ["1-4", "1 to 4"], ["5+", "5 or more"]], pts: { "1-4": 0.5, "5+": 1.5 } },
  { k: "tanning", q: "Have you ever used a tanning bed?", opts: [["no", "No"], ["yes", "Yes"]], pts: { yes: 1 } },
  { k: "personal", q: "Have you had melanoma or another skin cancer before?", opts: [["no", "No"], ["other", "Other skin cancer"], ["melanoma", "Melanoma"]], pts: { other: 1.5, melanoma: 3 } },
  { k: "family", q: "Has a parent, brother, sister, or child had melanoma?", opts: [["no", "No"], ["unsure", "Not sure"], ["yes", "Yes"]], pts: { yes: 1.5 } },
  { k: "immune", q: "Do you take medicine that weakens your immune system, or have you had an organ transplant?", opts: [["no", "No"], ["yes", "Yes"]], pts: { yes: 1.5 } },
  { k: "age", q: "How old are you?", opts: [["under-30", "Under 30"], ["30-49", "30 to 49"], ["50+", "50 or older"]], pts: { "50+": 0.5 } }
];
const FACTOR_TEXT = { skin: l => `Skin type: ${l.toLowerCase()}`, hair: l => `Natural ${l.toLowerCase()} hair`, freckles: l => `Freckles: ${l.toLowerCase()}`, moles: l => `${l} moles`,
  atypical: () => "Atypical moles diagnosed", burns: l => `${l} blistering sunburns`, tanning: () => "Tanning bed use", personal: l => `Past ${l.toLowerCase()}`,
  family: () => "Melanoma in a close relative", immune: () => "Weakened immune system", age: () => "Age 50 or older" };
function profileResult(p) {
  let pts = 0, answered = 0; const factors = [];
  for (const q of QUESTIONS) {
    const a = p[q.k]; if (a == null) continue;
    const opt = q.opts.find(o => o[0] === a); if (!opt) continue;
    answered++; const v = (q.pts || {})[a] || 0; pts += v;
    if (v >= 0.5) factors.push({ k: q.k, text: FACTOR_TEXT[q.k](opt[1]), v });
  }
  factors.sort((a, b) => b.v - a.v);
  let band = "average", label = "Average baseline", advice = "Check your skin once a month and see a dermatologist if anything changes.";
  if (pts >= 5) { band = "high"; label = "Higher baseline"; advice = "Check your skin monthly, track every spot you are unsure about, and ask a dermatologist about a regular full-body skin exam."; }
  else if (pts >= 2) { band = "elevated"; label = "Somewhat raised baseline"; advice = "Check your skin monthly and photograph any spot you are unsure about so you can compare over time."; }
  return { pts, answered, factors, band, label, advice, dark: ["IV", "V", "VI"].includes(p.skin) };
}

/* ----------------------------------------------------------------------------
   Body map. Front view is drawn facing you, so the person's right side is on YOUR left.
   ---------------------------------------------------------------------------- */
function personSide(view, x) { return view === "front" ? (x < 100 ? "Right" : "Left") : (x < 100 ? "Left" : "Right"); }
function regionAt(view, x, y) {
  const side = personSide(view, x);
  if (y < 62) return view === "front" ? "Face" : "Scalp / back of head";
  if (y < 80) return "Neck";
  if ((x < 62 || x > 138) && y < 255) return side + (y < 150 ? " upper arm" : y < 222 ? " forearm" : " hand");
  if (y < 180) return view === "front" ? (y < 130 ? "Chest" : "Abdomen") : (y < 140 ? "Upper back" : "Lower back");
  if (y < 230) return view === "front" ? side + " hip / pelvis" : side + " buttock";
  if (y < 330) return side + (view === "front" ? " thigh" : " back of thigh");
  if (y < 404) return side + (view === "front" ? " shin" : " calf");
  return side + " foot";
}
const REGION_PRESETS = {
  front: [["Face", 100, 36], ["Neck", 100, 67], ["Chest", 100, 108], ["Abdomen", 100, 155], ["Right upper arm", 50, 112], ["Right forearm", 40, 190], ["Right hand", 34, 238], ["Left upper arm", 150, 112], ["Left forearm", 160, 190], ["Left hand", 166, 238], ["Right hip", 80, 205], ["Left hip", 120, 205], ["Right thigh", 82, 280], ["Left thigh", 118, 280], ["Right shin", 84, 365], ["Left shin", 116, 365], ["Right foot", 82, 414], ["Left foot", 118, 414]],
  back: [["Scalp / back of head", 100, 36], ["Neck", 100, 67], ["Upper back", 100, 110], ["Lower back", 100, 160], ["Left upper arm", 50, 112], ["Left forearm", 40, 190], ["Left hand", 34, 238], ["Right upper arm", 150, 112], ["Right forearm", 160, 190], ["Right hand", 166, 238], ["Left buttock", 82, 205], ["Right buttock", 118, 205], ["Left back of thigh", 82, 280], ["Right back of thigh", 118, 280], ["Left calf", 84, 365], ["Right calf", 116, 365], ["Left foot", 82, 414], ["Right foot", 118, 414]]
};
const CAT_COLOR = { routine: "var(--low)", recheck: "var(--watch)", evaluate: "var(--high)", unreliable: "var(--muted)" };
function bodySVG(view, pending) {
  const dots = state.lesions.filter(l => l.view === view).map(l => {
    const c = lesionCategory(l);
    return `<circle class="dot" data-lesion="${l.id}" cx="${l.x}" cy="${l.y}" r="6.5" fill="${CAT_COLOR[c]}" style="color:${CAT_COLOR[c]}"><title>${esc(l.code + " " + l.name)}: ${CATEGORY[c].short}</title></circle>`;
  }).join("");
  const pend = pending && pending.view === view ? `<circle class="pending" cx="${pending.x}" cy="${pending.y}" r="9"/>` : "";
  return `<svg class="body-svg" id="bodysvg" viewBox="0 0 200 430" role="img" aria-label="${view} body outline with ${state.lesions.filter(l => l.view === view).length} tracked spots. Click or tap to mark a new spot; keyboard users can use the body-area list.">
    <g>${bodyShapes()}${view === "front" ? '<path d="M90 40 q10 7 20 0" fill="none" stroke="var(--skin-line)" stroke-width="1.2"/><circle cx="91" cy="32" r="2" fill="var(--skin-line)"/><circle cx="109" cy="32" r="2" fill="var(--skin-line)"/>' : '<path d="M100 84 L100 222" stroke="var(--skin-line)" stroke-width="1" stroke-dasharray="2 3"/>'}</g>
    <text x="6" y="14" font-size="9" fill="var(--muted)" font-family="var(--f-mono)">${view === "front" ? "R" : "L"}</text>
    <text x="186" y="14" font-size="9" fill="var(--muted)" font-family="var(--f-mono)">${view === "front" ? "L" : "R"}</text>
    ${dots}${pend}
  </svg>`;
}
function bodyShapes() {
  return `<circle class="part" cx="100" cy="36" r="24"/><rect class="part" x="90" y="56" width="20" height="20" rx="6"/>
<path class="part" d="M62 80 Q100 70 138 80 L146 150 Q142 190 136 228 L64 228 Q58 190 54 150 Z"/>
<path class="part" d="M62 82 Q48 86 44 104 L30 210 Q28 222 34 224 L42 224 Q46 220 48 208 L62 120 Z"/>
<path class="part" d="M138 82 Q152 86 156 104 L170 210 Q172 222 166 224 L158 224 Q154 220 152 208 L138 120 Z"/>
<ellipse class="part" cx="34" cy="238" rx="9" ry="15"/><ellipse class="part" cx="166" cy="238" rx="9" ry="15"/>
<path class="part" d="M64 226 L98 226 L96 400 Q96 408 88 408 L78 408 Q72 408 72 400 Z"/>
<path class="part" d="M102 226 L136 226 L128 400 Q128 408 122 408 L112 408 Q104 408 104 400 Z"/>
<ellipse class="part" cx="82" cy="414" rx="14" ry="7"/><ellipse class="part" cx="118" cy="414" rx="14" ry="7"/>`;
}
const inBody = (x, y) => y > 10 && y < 424 && x > 20 && x < 180;

/* ============================================================================
   Rendering
   ============================================================================ */
const TABS = ["overview", "map", "profile", "report", "method", "learn", "privacy"];
function setTab(t, opts = {}) {
  state.tab = t; state.confirm = null;
  if (t !== "map") { state.lesionId = null; if (!opts.keepIntake) state.intake = null; }
  if (t !== "map") state.mapPrompt = false;
  render();
  playEnter();
  window.scrollTo({ top: 0 });
  $("#main").focus({ preventScroll: true });
  try { history.replaceState(null, "", "#" + t); } catch (e) { /* not allowed in some frames */ }
}
function render() {
  $$(".tab").forEach(b => b.setAttribute("aria-current", b.dataset.tab === state.tab ? "page" : "false"));
  document.body.classList.add("sec");
  document.body.dataset.section = state.tab;
  const main = $("#main");
  if (state.loading) { main.innerHTML = `<div class="row"><span class="spinner"></span><span class="muted">Measuring saved photos…</span></div>`; return; }
  const views = { overview: renderOverview, map: () => state.lesionId ? renderLesion() : renderMap(), profile: renderProfile, report: renderReport, method: renderMethod, learn: renderLearn, privacy: renderPrivacy };
  main.innerHTML =
    `<div class="banner error" id="storage-error" ${state.storageError ? "" : "hidden"}><span>${esc(state.storageError || "")}</span><button class="btn small" data-goto="privacy">Back up data</button></div>` +
    (state.examples ? `<div class="banner no-print"><span><b>Example spots are loaded.</b> Their photos are drawn by the app's test generator, not real skin. Clear them to start your own logbook.</span><button class="btn small" data-action="clear-examples">Clear examples</button></div>` : "") +
    views[state.tab]() +
    `<p class="footer">${DISCLAIMER} Everything is processed and stored inside this browser; no photo or answer is sent anywhere.</p>`;
  afterRender();
}
const disclaimerBox = () => `<div class="disclaimer" role="note"><b>Not a diagnosis.</b><span>${DISCLAIMER}</span></div>`;
function playEnter() { const m = $("#main"); m.classList.remove("enter"); void m.offsetWidth; m.classList.add("enter"); }
function rerenderKeepScroll() { const y = window.scrollY; render(); window.scrollTo(0, y); }

/* ---------- Overview ---------- */
function duckItems() { return state.lesions.map(l => { const r = reliableEntries(l); return r.length ? { id: l.id, metrics: r[r.length - 1].metrics } : null; }).filter(Boolean); }
function homeStats() {
  const L = state.lesions;
  const due = L.map(l => ({ l, d: nextPhotoDue(l) })).filter(x => x.d).sort((a, b) => a.d - b.d || byPriority(a.l, b.l));
  return {
    spots: L.length,
    photos: L.reduce((s, l) => s + l.entries.length, 0),
    changes: L.filter(l => { const e = latestEntry(l); return e && e.comparison && e.comparison.level !== "minimal"; }).length,
    evaluate: L.filter(l => lesionCategory(l) === "evaluate"),
    next: due[0] || null,
    counts: Object.keys(PRIORITY).reduce((o, k) => (o[k] = L.filter(l => lesionCategory(l) === k).length, o), {})
  };
}
const ICONS = {
  map: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="4.5" r="2.5"/><path d="M7 9h10l-1.5 6H13l-.5 6h-1l-.5-6H8.5z"/><circle cx="14.5" cy="11" r="1" fill="currentColor"/></svg>',
  profile: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/><path d="M9 12l2 2 4-4"/></svg>',
  report: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 12h7M9 16h5"/></svg>',
  method: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="9" width="5" height="6" rx="1"/><rect x="16" y="9" width="5" height="6" rx="1"/><circle cx="12" cy="12" r="2.5"/><path d="M8 12h1.5M14.5 12H16"/></svg>',
  learn: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M3 6c3-1.5 6-1.5 9 0v13c-3-1.5-6-1.5-9 0zM21 6c-3-1.5-6-1.5-9 0v13c3-1.5 6-1.5 9 0z"/></svg>',
  privacy: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="6" y="2.5" width="12" height="19" rx="2"/><path d="M12 8l3 1.3v2.4c0 2-1.3 3.5-3 4.3-1.7-.8-3-2.3-3-4.3V9.3z"/></svg>'
};
function miniBody(view) {
  const dots = state.lesions.filter(l => l.view === view).map(l => `<circle cx="${l.x}" cy="${l.y}" r="10" fill="${CAT_COLOR[lesionCategory(l)]}" stroke="var(--surface)" stroke-width="3"/>`).join("");
  return `<svg viewBox="0 0 200 430" aria-hidden="true">${bodyShapes()}${dots}</svg>`;
}
function workflowSteps() {
  const L = state.lesions, any = f => L.some(f);
  const firstWith = f => L.find(f);
  const withCmp = firstWith(l => l.entries.some(e => e.comparison));
  const withRel = firstWith(l => reliableEntries(l).length);
  return [
    { tag: "TRACK", title: "Map a spot", done: L.length > 0, go: { goto: "map" } },
    { tag: "TRACK", title: "Take a photo", done: any(l => l.entries.length), go: L[0] ? { lesion: L[0].id } : { goto: "map" } },
    { tag: "UNDERSTAND", title: "See the analysis", done: !!withRel, go: withRel ? { lesion: withRel.id } : { goto: "map" } },
    { tag: "COMPARE", title: "Track over time", done: any(l => reliableEntries(l).length >= 2), go: withCmp ? { lesion: withCmp.id } : { goto: "map" } },
    { tag: "COMPARE", title: "View change", done: !!withCmp, go: withCmp ? { lesion: withCmp.id } : { goto: "map" } },
    { tag: "PREPARE", title: "Visit report", done: null, ready: !!withRel, go: { goto: "report" } }
  ];
}
function renderOverview() {
  const st = homeStats(), pr = profileResult(state.profile);
  const L = [...state.lesions].sort(byPriority);
  const bytes = storageBytes();
  const next = st.next;
  const steps = workflowSteps();
  const attr = go => go.lesion ? `data-lesion="${go.lesion}"` : `data-goto="${go.goto}"`;
  return `
  <section class="home-hero">
    <div class="stack hero-copy">
      <div class="hero-kicker"><span class="hero-icon" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><path d="M12 1v3M12 20v3M1 12h3M20 12h3"/></svg></span><span class="label eyebrow">Personal skin monitoring</span></div>
      <h1>Know what’s changing.</h1>
      <p class="lead">Track skin spots over time, understand visible changes, and prepare clearer information for your dermatologist.</p>
      <div class="row"><button class="btn primary" data-action="track-new">Track a new spot</button><button class="btn" data-goto="map">View skin map</button></div>
    </div>
    <div class="today" aria-labelledby="today-h">
      <div class="row between"><h2 id="today-h">Today</h2><span class="tiny muted mono">${fmtDate(Date.now())}</span></div>
      <div class="today-grid">
        <div><div class="label">Next recommended photo</div><div class="v" style="font-size:1.1rem;padding-top:4px">${next ? (next.d <= Date.now() ? "Due now" : fmtShort(next.d)) : "—"}</div><div class="tiny muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${next ? esc(next.l.code + " " + next.l.name) : "No spots yet"}</div></div>
        <div><div class="label">Tracked spots</div><div class="v">${st.spots}</div></div>
        <div><div class="label">Changes detected</div><div class="v">${st.changes}</div><div class="tiny muted">latest photo vs previous</div></div>
        <div><div class="label">Photos stored</div><div class="v">${st.photos}</div></div>
      </div>
      ${st.evaluate.length ? `<p class="small"><span class="pill cat-evaluate">${st.evaluate.length} to consider evaluating</span></p>` : ""}
      <button class="btn primary" data-action="continue" style="align-self:flex-start">${next ? "Continue monitoring" : "Track your first spot"}</button>
    </div>
  </section>
  ${disclaimerBox()}
  <section class="stack band flow-band" aria-labelledby="flow-h">
    <h2 id="flow-h">How tracking works</h2>
    <ol class="flow">${steps.map((s, i) => `<li class="${s.done ? "done" : ""}"><button ${attr(s.go)}><span class="step-dot" aria-hidden="true">${s.done ? "✓" : i + 1}</span><span class="stage-tag">${s.tag}</span><b class="small"><span class="sr-only">Step ${i + 1}: </span>${s.title}</b><span class="st">${s.done ? "✓ Done" : s.ready ? "Ready" : "Not yet"}</span></button></li>`).join("")}</ol>
  </section>
  <section class="stack" aria-labelledby="mod-h">
    <h2 id="mod-h">What would you like to do?</h2>
    <div class="modules">
      <a class="module sec m-map" href="#map" data-goto="map" style="--accent-vivid:var(--c-map)">
        <div class="m-body">
          <div class="stack-s"><span class="m-icon">${ICONS.map}</span><h3>Map your skin</h3><p class="m-desc">See where your tracked spots are located and add new ones.</p>
            <span class="m-status">${st.spots} spot${st.spots === 1 ? "" : "s"} currently tracked</span>
            <div class="count-pills">${st.counts.evaluate ? `<span class="pill cat-evaluate">${st.counts.evaluate} evaluate</span>` : ""}${st.counts.recheck ? `<span class="pill cat-recheck">${st.counts.recheck} recheck</span>` : ""}${st.counts.routine ? `<span class="pill cat-routine">${st.counts.routine} routine</span>` : ""}</div></div>
          <div class="mini-bodies" role="img" aria-label="Front and back outlines with ${st.spots} tracked spots">${miniBody("front")}${miniBody("back")}</div>
        </div>
        <span class="m-cta">Open body map <i>→</i></span>
      </a>
      <a class="module sec" href="#profile" data-goto="profile" style="--accent-vivid:var(--c-profile)">
        <span class="m-icon">${ICONS.profile}</span><h3>Understand your baseline</h3>
        <p class="m-desc">Review personal and family factors that can influence how closely you monitor your skin.</p>
        <span class="m-status">${pr.answered} of ${QUESTIONS.length} questions completed${pr.answered ? " · " + pr.label.toLowerCase() : ""}</span>
        <div class="meter" aria-hidden="true"><i style="width:${Math.min(100, pr.pts / 9 * 100)}%"></i></div>
        <span class="m-cta">View risk profile <i>→</i></span>
      </a>
      <a class="module sec" href="#report" data-goto="report" style="--accent-vivid:var(--c-report)">
        <span class="m-icon">${ICONS.report}</span><h3>Prepare for a visit</h3>
        <p class="m-desc">Turn your tracked photos, changes, and symptoms into a clear summary.</p>
        <span class="m-status">${st.spots} tracked spot${st.spots === 1 ? "" : "s"} ready · ${st.photos} photos</span>
        <span class="m-cta">Build visit report <i>→</i></span>
      </a>
    </div>
    <div class="modules-row">
      <a class="module sec" href="#method" data-goto="method" style="--accent-vivid:var(--c-method)">
        <span class="m-icon">${ICONS.method}</span><h3>See the science</h3>
        <p class="m-desc">Explore how Dermalytix turns photographs into explainable measurements.</p>
        <div class="mini-pipe" id="home-pipe" aria-label="Photo, segment, measure and compare steps for one of your spots">${duckItems().length ? `<canvas width="64" height="64"></canvas><span>→</span><canvas width="64" height="64"></canvas><span>→</span><canvas width="64" height="64"></canvas><span>→</span><canvas width="64" height="64"></canvas>` : `<span>Photo → Segment → Measure → Compare</span>`}</div>
        <span class="m-status">${Array.isArray(state.tests) ? `${state.tests.filter(t => t.pass).length}/${state.tests.length} validation tests passed` : `${VALIDATION_TESTS.length} validation tests you can run`}</span>
        <span class="m-cta">Explore the analysis <i>→</i></span>
      </a>
      <a class="module sec" href="#learn" data-goto="learn" style="--accent-vivid:var(--c-learn)">
        <span class="m-icon">${ICONS.learn}</span><h3>Learn what to watch</h3>
        <p class="m-desc">Understand ABCDE, self-check techniques, and when to consider professional evaluation.</p>
        <div class="mini-letters" aria-hidden="true">${["A", "B", "C", "D", "E"].map(k => mini(k)).join("")}</div>
        <span class="m-cta">Learn &amp; find care <i>→</i></span>
      </a>
      <a class="module sec" href="#privacy" data-goto="privacy" style="--accent-vivid:var(--c-privacy)">
        <span class="m-icon">${ICONS.privacy}</span><h3>Your data, your control</h3>
        <p class="m-desc">See where your photos are stored, export your logbook, or delete your data.</p>
        <span class="m-status">${bytes == null ? "Storage unavailable" : `${(bytes / 1024).toFixed(0)} KB stored on this device only`}</span>
        ${bytes != null ? `<div class="meter" aria-hidden="true"><i style="width:${Math.max(1, Math.min(100, bytes / 5242880 * 100)).toFixed(1)}%"></i></div>` : ""}
        <span class="m-cta">Privacy &amp; data <i>→</i></span>
      </a>
    </div>
  </section>
  ${st.evaluate.length ? `<div class="callout"><b>${st.evaluate.length === 1 ? "One spot has" : st.evaluate.length + " spots have"} measured changes or symptoms worth showing to a professional:</b> ${st.evaluate.map(l => `<a href="#map" data-lesion="${l.id}">${esc(l.code + " " + l.name)}</a>`).join(", ")}. Consider having ${st.evaluate.length === 1 ? "it" : "them"} evaluated.</div>` : ""}
  <section class="stack">
    <div class="row between"><h2>Tracked spots</h2><button class="btn small" data-goto="map">Body map</button></div>
    <div class="panel" style="padding-block:4px">${L.length ? L.map(spotRow).join("") : `<p style="padding:16px 0">No spots yet. Choose “Track a new spot” to begin.</p>`}</div>
  </section>
  ${renderDucklingPanel(null)}`;
}
async function drawHomePreview() {
  const box = $("#home-pipe"); if (!box) return;
  const cvs = $$("canvas", box); if (cvs.length < 4) return;
  const l = state.lesions.find(x => x.entries.some(e => e.comparison)) || state.lesions.find(x => reliableEntries(x).length);
  if (!l) return;
  const e = [...l.entries].reverse().find(x => x.comparison) || reliableEntries(l).slice(-1)[0];
  const a = await getAnalysis(e), img = await loadImage(e.img);
  const c0 = cvs[0].getContext("2d"); c0.drawImage(img, 0, 0, 64, 64);
  cvs[1].getContext("2d").drawImage(pixelLayer(WORK, i => a.mask[i] ? [20, 28, 40, 255] : [235, 240, 244, 255]), 0, 0, 64, 64);
  const c2 = cvs[2].getContext("2d"); c2.drawImage(img, 0, 0, 64, 64);
  if (a.contour) { c2.strokeStyle = "#38BDF8"; c2.lineWidth = 1.5; c2.beginPath(); a.contour.forEach(([x, y], i) => { const X = (x + .5) / 4, Y = (y + .5) / 4; i ? c2.lineTo(X, Y) : c2.moveTo(X, Y); }); c2.closePath(); c2.stroke(); }
  const c3 = cvs[3].getContext("2d");
  if (e.comparison) {
    const older = l.entries.find(x => x.id === e.comparison.prevId), cmp = await getComparison(older, e), { G, prevMask, curMask } = cmp.canonical;
    const d = new ImageData(G, G);
    for (let i = 0; i < G * G; i++) { const c = prevMask[i] && curMask[i] ? [70, 80, 92] : curMask[i] ? [240, 138, 36] : prevMask[i] ? [59, 130, 246] : [235, 240, 244]; d.data.set([...c, 255], i * 4); }
    c3.drawImage(rgbaToCanvas(d.data, G), 0, 0, 64, 64);
  } else { c3.fillStyle = "#E8EDF1"; c3.fillRect(0, 0, 64, 64); }
}
function spotRow(l) {
  const e = latestEntry(l), cat = lesionCategory(l), nd = nextPhotoDue(l);
  const d = e && e.metrics && e.metrics.diameterMm ? e.metrics.diameterMm.toFixed(1) + " mm" : "no scale";
  return `<button class="spot-row" data-lesion="${l.id}">
    <img src="${e ? e.img : ""}" alt="">
    <div style="min-width:0"><h3>${esc(l.code)} · ${esc(l.name)}</h3><p class="small muted">${l.entries.length} photo${l.entries.length === 1 ? "" : "s"} since ${fmtShort(l.created)} · ${d}${nd ? ` · next photo ${nd <= Date.now() ? "now" : fmtShort(nd)}` : ""}</p></div>
    ${catPill(cat)}
  </button>`;
}
function renderDucklingPanel(focusId) {
  const items = duckItems();
  const r = uglyDuckling(items);
  const head = `<div class="row between"><h2>${focusId ? "Compared with your other spots" : "Which spot looks different from the rest?"}</h2><span class="pill cat-none">Experimental</span></div>`;
  if (!r.ok) return `<section class="panel stack">${head}<p class="small muted">${esc(r.reason)} Dermatologists call a spot that looks unlike a person's other spots an "ugly duckling".</p></section>`;
  const max = Math.max(3, ...r.results.map(x => x.score));
  const name = id => { const l = state.lesions.find(x => x.id === id); return l ? l.code + " " + l.name : id; };
  const out = r.outlierId;
  const focus = focusId ? r.results.find(x => x.id === focusId) : null;
  let sentence;
  if (focus) sentence = out === focusId ? `This spot differs more from your other tracked spots than any other, mainly by being ${focus.drivers.map(d => d.label).join(", ") || "different on several features at once"}.` :
    `This spot does not stand out from your other tracked spots (difference score ${focus.score.toFixed(2)}).`;
  else sentence = out ? `<b>${esc(name(out))}</b> differs more from your other tracked spots, mainly by being ${esc(r.results[0].drivers.map(d => d.label).join(", ") || "different on several features")}.` : "None of your tracked spots stands out clearly from the others.";
  return `<section class="panel stack">${head}
    <p class="small">${sentence}</p>
    <div class="comp-bars" role="list">${r.results.map(x => `<div class="comp-bar" role="listitem" style="grid-template-columns:minmax(0,170px) minmax(0,1fr) 44px"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap${x.id === focusId ? ";font-weight:700" : ""}">${esc(name(x.id))}</span><span class="track"><i style="width:${(x.score / max * 100).toFixed(1)}%;background:${x.id === out ? "var(--high)" : "var(--accent)"}"></i></span><span class="mono tiny" style="text-align:right">${x.score.toFixed(2)}</span></div>`).join("")}</div>
    <details><summary>How was this calculated?</summary><div class="how">
      <p>For each spot's latest reliable photo, the app computes ${r.features.length} features: darkness, redness and brown tone relative to your skin (CIELAB), color variety, asymmetry, border irregularity${r.usedSize ? " and size in mm" : " (size is skipped because not every photo is calibrated)"}.</p>
      <p>Each feature is compared with your <i>other</i> spots using a robust z-score, <span class="formula">z = (x − median) / max(1.4826·MAD, floor)</span>, and the difference score is the root-mean-square of the z-scores. A spot is highlighted when its score is at least 1.6 and at least 1.3× the next highest.</p>
      ${r.fewSpots ? "<p>With fewer than 5 spots, this comparison is weak. Track more spots to make it meaningful.</p>" : ""}
      <p>Standing out does not mean a spot is dangerous, and blending in does not mean it is safe.</p>
    </div></details>
  </section>`;
}

/* ---------- Body map ---------- */
function renderMap() {
  const onSide = state.lesions.filter(l => l.view === state.view);
  const it = state.intake && state.intake.mode === "new" ? state.intake : null;
  return `
  <section class="stack page-head">
    <span class="label eyebrow">Body map</span>
    <h1>Where are the spots you want to track?</h1>
    <p class="lead">Tap the outline where a spot is, or choose a body area from the list. Tap a colored dot to open that spot's photo history.</p>
  </section>
  ${state.mapPrompt && !it ? `<div class="banner" role="status"><span><b>Where is the new spot?</b> Tap its location on the outline, or pick a body area under the outline and choose Add. Switch Front/Back if needed.</span></div>` : ""}
  <section class="map-wrap">
    <div class="map-stage">
      <div class="seg" role="group" aria-label="Body side"><button data-view="front" aria-pressed="${state.view === "front"}">Front</button><button data-view="back" aria-pressed="${state.view === "back"}">Back</button></div>
      <div class="figure-glow">${bodySVG(state.view, it && it.pending)}</div>
      <div class="row tiny" style="justify-content:center;gap:8px"><span class="pill cat-routine">Routine</span><span class="pill cat-recheck">Recheck</span><span class="pill cat-evaluate">Evaluate</span></div>
      <div class="field" style="max-width:290px"><label for="region-select">Or add a spot by body area</label>
        <div class="row" style="flex-wrap:nowrap"><select id="region-select">${REGION_PRESETS[state.view].map(([n, x, y], i) => `<option value="${i}">${n}</option>`).join("")}</select><button class="btn" data-action="add-by-region">Add</button></div></div>
    </div>
    <div class="stack" style="min-width:0">
      ${it ? renderIntake(it) : `<div class="panel stack card-primary">
        <h3>${onSide.length} spot${onSide.length === 1 ? "" : "s"} on the ${state.view}</h3>
        <div>${onSide.map(spotRow).join("") || `<p class="muted">Nothing marked on this side yet.</p>`}</div>
      </div>${photoTips()}`}
    </div>
  </section>`;
}
function photoTips() {
  return `<div class="stack small tips"><h3>For photos you can compare</h3><ul class="reasons">
    <li><b>Best:</b> place the Dermalytix calibration card over the spot (see Learn &amp; care). The app then finds the scale, angle and colours automatically.</li>
    <li>Use bright, indirect daylight. Turn off the flash.</li>
    <li>Keep the same distance each time, about a hand's width away.</li>
    <li>Lay a ruler beside the spot, then draw the scale line across 10 mm of it. That turns pixels into millimetres.</li>
    <li>Center the spot and leave space around it. Leave your face and other identifying features out.</li></ul></div>`;
}

/* ---------- Photo intake (shared by "new spot" and "check-in") ---------- */
const REF_PRESETS = [["ruler10", "Ruler: 10 mm span", 10], ["penny", "US penny (19.05 mm)", 19.05], ["nickel", "US nickel (21.21 mm)", 21.21], ["dime", "US dime (17.91 mm)", 17.91], ["quarter", "US quarter (24.26 mm)", 24.26], ["custom", "Something else (enter length)", null]];
function newIntake(mode, extra) {
  return { mode, ...extra, img: null, rotated: null, rotation: 0, zoom: 1, center: { x: 0.5, y: 0.5 }, cropCanvas: null, rgba: null, analysis: null,
    tool: "center", scaleMethod: "none", line: null, card: null, colorCorrect: true, refPreset: "ruler10", knownMm: 10, fieldMm: null, symptoms: {}, saveAnyway: false,
    date: new Date().toISOString().slice(0, 10), busy: false, message: "" };
}
function renderIntake(it) {
  const l = it.lesionId ? state.lesions.find(x => x.id === it.lesionId) : null;
  const title = it.mode === "new" ? "New spot" : "Add a check-in photo";
  const head = `<div class="row between"><h2>${title}</h2><button type="button" class="btn ghost small" data-action="cancel-intake">Cancel</button></div>`;
  if (!it.img) return `<div class="panel stack" id="intake">${head}
    ${it.mode === "new" ? `<div class="field"><label for="in-name">Name</label><input type="text" id="in-name" maxlength="80" value="${esc(it.name || "")}"><span class="hint">Location: ${esc(regionAt(it.pending.view, it.pending.x, it.pending.y))}, ${it.pending.view} view.</span></div>` : `<p class="small muted">Try to match the distance and light of your last photo${l ? ` from ${fmtDate(latestEntry(l).date)}` : ""}.</p>`}
    <div class="photo-buttons">
      <label class="photo-pick" id="pick-camera"><svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="3" y="6" width="18" height="14" rx="2"/><circle cx="12" cy="13" r="3.5"/><path d="M8 6l1.5-2h5L16 6"/></svg>Take a photo<input class="sr-only" type="file" id="in-camera" accept="image/*" capture="environment"></label>
      <label class="photo-pick" id="pick-file"><svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/></svg>Choose a photo<input class="sr-only" type="file" id="in-file" accept="image/*"></label>
    </div>
    <p class="hint">On a computer you can also drag a photo onto either box. Photos are processed on this device only.</p>
  </div>`;
  const cardOk = !!(it.card && it.card.ok);
  const methods = [["card", "Card (auto)"], ["none", "No scale"], ["reference", "Reference object"], ["field", "Photo width"]];
  const cardMode = it.scaleMethod === "card" && cardOk;
  return `<div class="panel stack card-primary" id="intake">${head}
    <div class="intake">
      <div class="stack" style="min-width:0">
        <div class="canvas-box"><canvas id="intake-canvas" width="512" height="512" aria-label="${cardMode ? "Card window, flattened and colour-corrected, with the detected outline." : `Cropped photo with detected outline. ${it.tool === "line" ? "Drag across the reference object to draw the scale line." : "Tap to center the spot."}`}"></canvas><span class="tag" id="intake-tag"></span></div>
        ${cardMode ? `<p class="small muted">Framing, scale, angle and colour come from the card, so there is nothing to crop or draw.</p>
        <div class="row"><button class="btn small" data-action="intake-rotate">Rotate 90°</button><button class="btn small" data-action="intake-replace">Choose another photo</button></div>` : `
        <div class="seg" role="group" aria-label="What tapping the photo does">
          <button data-action="intake-tool" data-tool="center" aria-pressed="${it.tool === "center"}">Tap to center</button>
          <button data-action="intake-tool" data-tool="line" aria-pressed="${it.tool === "line"}" ${it.scaleMethod === "reference" ? "" : "disabled title=\"Choose Reference object below first\""}>Draw scale line</button>
        </div>
        <div class="slider"><label for="in-zoom" class="small">Zoom</label><input type="range" id="in-zoom" min="1" max="6" step="0.1" value="${it.zoom}"><span class="mono tiny" id="zoom-val">${it.zoom.toFixed(1)}×</span></div>
        <div class="row"><button class="btn small" data-action="intake-rotate">Rotate 90°</button><button class="btn small" data-action="intake-replace">Choose another photo</button></div>`}
      </div>
      <div class="stack" style="min-width:0">
        ${renderCardPanel(it)}
        <div class="stack-s"><div class="row between"><h3>Photo-quality checks</h3><span id="intake-qstatus"></span></div><ul class="checklist" id="intake-quality"><li><span class="spinner"></span><span>Checking…</span></li></ul>
          <p class="tiny muted">Simple automatic checks, not clinically validated.</p></div>
        <fieldset class="stack-s" style="border:0;padding:0;margin:0"><legend class="lbl" style="font-weight:600;margin-bottom:6px">Size scale</legend>
          <div class="seg" role="group" aria-label="Scale method">${methods.map(([k, t]) => `<button data-action="intake-scale" data-method="${k}" aria-pressed="${it.scaleMethod === k}" ${k === "card" && !cardOk ? `disabled title="No usable calibration card was found in this photo"` : ""}>${t}</button>`).join("")}</div>
          ${it.scaleMethod === "reference" ? `<div class="field"><label for="in-ref">Reference in the photo</label><select id="in-ref">${REF_PRESETS.map(([k, t]) => `<option value="${k}" ${it.refPreset === k ? "selected" : ""}>${t}</option>`).join("")}</select></div>
            <div class="field"><label for="in-known">Real length of the line you draw (mm)</label><input type="number" id="in-known" min="0.5" max="300" step="0.01" value="${it.knownMm ?? ""}"></div>
            <p class="hint">Choose <b>Draw scale line</b>, then drag across the object (for a coin, edge to edge through the center).</p>` : ""}
          ${it.scaleMethod === "field" ? `<div class="field"><label for="in-field">Width of the square preview, in mm</label><input type="number" id="in-field" min="3" max="300" step="0.5" value="${it.fieldMm ?? ""}" placeholder="e.g. 25"><span class="hint">An estimate. Diameters from this are labeled "estimated".</span></div>` : ""}
          <p class="small" id="intake-scale-status"></p>
        </fieldset>
        ${it.mode === "new" ? `<div class="field"><label for="in-name">Name</label><input type="text" id="in-name" maxlength="80" value="${esc(it.name || "")}"></div>` : ""}
        <div class="field"><label for="in-date">Photo date</label><input type="date" id="in-date" value="${it.date}" max="${new Date().toISOString().slice(0, 10)}"></div>
        <div class="field"><span class="lbl">Anything you have noticed?</span><div class="checks">
          ${[["isNew", "Appeared in the last few months"], ["changed", "Changed size, shape or color"], ["itches", "Itches"], ["bleeds", "Bleeds or crusts"], ["sore", "Sore that won't heal"]].map(([k, t]) => `<label class="chk"><input type="checkbox" data-sy="${k}" ${it.symptoms[k] ? "checked" : ""}> ${t}</label>`).join("")}
        </div></div>
        <div class="stack-s" id="intake-actions"></div>
      </div>
    </div>
  </div>`;
}
function renderCardPanel(it) {
  if (!it.card) return "";
  const c = it.card;
  if (!c.detection || !c.detection.found) return `<div class="stack-s card-secondary"><div class="row between"><h3>Calibration card</h3><span class="pill cat-none">Not found</span></div>
    <p class="small muted">${esc(c.reason || "No card was found.")} Without the card you can still use a ruler line or no scale. <a href="#learn" data-goto="learn">Get the printable card</a>.</p></div>`;
  const st = c.ok ? (c.confidence === "good" ? "cat-routine" : "cat-recheck") : "cat-evaluate";
  return `<div class="stack-s card-secondary" id="card-panel">
    <div class="row between"><h3>Calibration card</h3><span class="pill ${st}">${c.ok ? `Found · ${c.confidence}` : "Found, not usable"}</span></div>
    <div class="canvas-box" style="aspect-ratio:auto"><canvas id="intake-card-canvas" width="512" height="384" aria-label="Your photo with the detected card outlined: markers in pink, card edge in blue, window in yellow."></canvas></div>
    <ul class="checklist">${qualityList({ checks: c.checks || [] })}</ul>
    ${c.ok ? `<label class="chk"><input type="checkbox" id="in-colorcorrect" ${it.colorCorrect ? "checked" : ""} ${c.colorMatrix ? "" : "disabled"}> Correct colours using the card's patches</label>` : `<p class="small q-fail">Fix the failed card check and retake the photo, or choose another scale method below.</p>`}
  </div>`;
}
function updateIntakeDynamic() {
  const it = state.intake; if (!it || !it.img) return;
  drawIntakeCanvas();
  const a = it.analysis;
  const qEl = $("#intake-quality"), sEl = $("#intake-qstatus"), act = $("#intake-actions"), sc = $("#intake-scale-status"), tag = $("#intake-tag");
  if (!qEl) return;
  if (!a) { qEl.innerHTML = `<li><span class="spinner"></span><span>Checking…</span></li>`; return; }
  qEl.innerHTML = qualityList(a.quality);
  sEl.innerHTML = `<span class="pill ${a.quality.status === "pass" ? "cat-routine" : a.quality.status === "warn" ? "cat-recheck" : "cat-evaluate"}">${a.quality.status === "pass" ? "Good" : a.quality.status === "warn" ? "Usable, with warnings" : "Not reliable"} · ${a.quality.score}/100</span>`;
  const s = intakeScale(it), st = scaleStatus(s);
  const d = a.metrics ? (a.metrics.diameterMm ? `${a.metrics.diameterMm.toFixed(1)} mm` : `${a.metrics.feretPx.toFixed(0)} px`) : "—";
  sc.innerHTML = `<b>Scale: ${st.label}.</b> ${it.scaleMethod === "reference" && !it.line ? "Draw the line on the photo to calibrate." : esc(st.detail)} ${a.metrics ? `Measured width: <span class="mono">${d}</span>.` : ""}${it.message ? `<br><span class="q-warn">${esc(it.message)}</span>` : ""}`;
  tag.textContent = a.metrics ? `${d} · quality ${a.quality.score}` : "no spot found";
  const fail = a.quality.status === "fail";
  act.innerHTML = `${fail ? `<p class="small q-fail"><b>This photo is not reliable enough to measure.</b> Fix the failed checks and retake it. You can still keep it for your records; it will be excluded from measurements and comparisons.</p>
      <label class="chk"><input type="checkbox" id="in-anyway" ${it.saveAnyway ? "checked" : ""}> Save it anyway, marked unreliable</label>` : ""}
    <div class="row"><button class="btn primary" data-action="intake-save" ${(!fail || it.saveAnyway) && !it.busy ? "" : "disabled"}>${it.mode === "new" ? "Save spot" : "Save and compare"}</button><span class="small muted" id="intake-status">${it.busy ? "Saving and measuring…" : ""}</span></div>`;
}
function qualityList(q) {
  const icon = { pass: "✓", warn: "!", fail: "✕" };
  return q.checks.map(c => `<li><span class="ico q-${c.status}" aria-label="${c.status}">${icon[c.status]}</span><span>${esc(c.label)}</span><span class="val">${esc(c.value)}</span>${c.status !== "pass" ? `<span class="det">${esc(c.detail)}</span>` : ""}</li>`).join("");
}
function intakeScale(it) {
  if (it.scaleMethod === "card" && it.card && it.card.ok) {
    const c = it.card, d = c.detection;
    return { method: "card", mmPerPx: c.mmPerPx, confidence: c.confidence, markers: d.markers.length, tilt: +d.tilt.toFixed(3), colorCorrected: !!c.colorCorrected, colorDeltaE: c.deltaEAfter == null ? null : +c.deltaEAfter.toFixed(2) };
  }
  if (it.scaleMethod === "reference" && it.line && it.knownMm > 0) {
    const c = calibrateFromLine(it.line.x1, it.line.y1, it.line.x2, it.line.y2, it.knownMm);
    if (c) { const preset = REF_PRESETS.find(p => p[0] === it.refPreset); return { method: "reference", mmPerPx: c.mmPerPx, confidence: c.confidence, linePx: c.linePx, line: { ...it.line }, knownMm: it.knownMm, refLabel: preset && preset[0] !== "custom" ? preset[1] : `${it.knownMm} mm reference` }; }
  }
  if (it.scaleMethod === "field" && it.fieldMm >= 3 && it.fieldMm <= 300) {
    const c = calibrateFromFieldWidth(it.fieldMm, WORK); return { method: "field", mmPerPx: c.mmPerPx, confidence: "estimated" };
  }
  return { method: "none", mmPerPx: null };
}
// Draw the photo (with rotation applied) into a canvas of at most 1600 px for cropping.
function makeRotated(img, rot) {
  const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * k), h = Math.round(img.naturalHeight * k);
  const swap = rot % 180 !== 0, cv = newCanvas(swap ? h : w, swap ? w : h), ctx = cv.getContext("2d");
  ctx.translate(cv.width / 2, cv.height / 2); ctx.rotate(rot * Math.PI / 180); ctx.drawImage(img, -w / 2, -h / 2, w, h);
  return cv;
}
function cropIntake(it) {
  if (it.scaleMethod === "card" && it.card && it.card.ok) {
    const cv = rgbaToCanvas(it.card.rectified, WORK);
    it.crop = null; it.cropCanvas = cv; it.rgba = it.card.rectified;
    return;
  }
  const src = it.rotated, w = src.width, h = src.height, side = Math.min(w, h) / it.zoom;
  const cx = Math.min(Math.max(it.center.x * w, side / 2), w - side / 2), cy = Math.min(Math.max(it.center.y * h, side / 2), h - side / 2);
  it.center = { x: cx / w, y: cy / h };
  it.crop = { sx: cx - side / 2, sy: cy - side / 2, side };
  const cv = newCanvas(WORK), ctx = cv.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, it.crop.sx, it.crop.sy, side, side, 0, 0, WORK, WORK);
  it.cropCanvas = cv; it.rgba = ctx.getImageData(0, 0, WORK, WORK).data;
}
/* Look for the calibration card. Detection runs on a copy at most 1000 px wide (fast), then the
   result is mapped back to the full-size photo, which is what gets flattened and colour-corrected. */
function runCardDetection(it) {
  try {
    const src = it.rotated, k = Math.min(1, 1000 / Math.max(src.width, src.height));
    const sw = Math.round(src.width * k), sh = Math.round(src.height * k);
    const small = newCanvas(sw, sh), sctx = small.getContext("2d", { willReadFrequently: true });
    sctx.drawImage(src, 0, 0, sw, sh);
    const det = detectCard(sctx.getImageData(0, 0, sw, sh).data, sw, sh);
    if (!det.found) { it.card = { ok: false, detection: det, reason: det.reason }; if (it.scaleMethod === "card") it.scaleMethod = "none"; return; }
    const full = src.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, src.width, src.height).data;
    const detFull = scaleDetection(det, src.width / sw, src.width, src.height);
    it.card = processCardPhoto(full, src.width, src.height, { detection: detFull, colorCorrect: it.colorCorrect });
    it.cardSource = { rgba: full, W: src.width, H: src.height, detection: detFull };
    if (it.card.ok) { it.scaleMethod = "card"; it.line = null; it.tool = "center"; }
    else if (it.scaleMethod === "card") it.scaleMethod = "none";
  } catch (e) { it.card = { ok: false, detection: { found: false }, reason: "Card detection failed: " + e.message }; }
}
// Re-run only the colour step (after the colour-correction checkbox changes).
function reprocessCard(it) {
  const s = it.cardSource; if (!s) return;
  it.card = processCardPhoto(s.rgba, s.W, s.H, { detection: s.detection, colorCorrect: it.colorCorrect });
}
let intakeTimer = null;
function scheduleIntakeAnalysis(recrop = true) {
  const it = state.intake; if (!it || !it.img) return;
  clearTimeout(intakeTimer);
  intakeTimer = setTimeout(() => {
    try {
      if (recrop || !it.rgba) cropIntake(it);
      it.analysis = analyzeImage(it.rgba, WORK, WORK, intakeScale(it).mmPerPx);
    } catch (e) { it.analysis = null; toast("The photo could not be analyzed: " + e.message); }
    updateIntakeDynamic();
  }, 60);
}
function cropChanged(it) { if (it.line) { it.line = null; it.message = "The scale line was cleared because the crop changed. Draw it again."; } }
async function takeIntakeFile(file) {
  const it = state.intake; if (!it) return;
  readIntakeInputs();
  if (!file) return;
  if (!/^image\//.test(file.type)) { toast("That file is not an image. Choose a JPG, PNG or HEIC photo."); return; }
  if (file.size > 30e6) { toast("That photo is larger than 30 MB. Choose a smaller one."); return; }
  try {
    const url = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(new Error("read failed")); r.readAsDataURL(file); });
    const img = await loadImage(url);
    Object.assign(it, { img, rotation: 0, zoom: 1, center: { x: 0.5, y: 0.5 }, line: null, analysis: null, message: "" });
    it.rotated = makeRotated(img, 0);
    runCardDetection(it);
    rerenderKeepScroll();
    scheduleIntakeAnalysis();
  } catch (e) { toast("This browser could not open that photo. Try a JPG or PNG."); }
}
function readIntakeInputs() {
  const it = state.intake; if (!it) return;
  const n = $("#in-name"); if (n) it.name = n.value;
  const d = $("#in-date"); if (d) it.date = d.value;
  const k = $("#in-known"); if (k) it.knownMm = parseFloat(k.value) || null;
  const f = $("#in-field"); if (f) it.fieldMm = parseFloat(f.value) || null;
  $$("#intake [data-sy]").forEach(c => { if (c.checked) it.symptoms[c.dataset.sy] = true; else delete it.symptoms[c.dataset.sy]; });
  const a = $("#in-anyway"); if (a) it.saveAnyway = a.checked;
}
async function saveIntake() {
  const it = state.intake; if (!it || !it.analysis || it.busy) return;
  readIntakeInputs();
  if (it.analysis.quality.status === "fail" && !it.saveAnyway) { toast("Fix the failed checks or tick “Save it anyway”."); return; }
  if (it.scaleMethod === "card" && !(it.card && it.card.ok)) { toast("The card is not usable in this photo. Retake it or choose another scale method."); return; }
  if (it.scaleMethod === "reference" && !it.line) { toast("Draw the scale line, or switch the scale to “No scale”."); return; }
  if (it.scaleMethod === "field" && !(it.fieldMm >= 3 && it.fieldMm <= 300)) { toast("Enter a photo width between 3 and 300 mm."); return; }
  const today = new Date().toISOString().slice(0, 10);
  let date = Date.now();
  if (it.date && it.date !== today) {
    const t = new Date(it.date + "T12:00:00").getTime();
    if (!Number.isFinite(t) || t > Date.now() || t < new Date("1990-01-01").getTime()) { toast("Choose a photo date between 1990 and today."); return; }
    date = t;
  }
  it.busy = true; updateIntakeDynamic();
  const entry = { id: uid(), date, img: it.cropCanvas.toDataURL("image/jpeg", 0.9), scale: intakeScale(it), symptoms: { ...it.symptoms }, saveAnyway: it.analysis.quality.status === "fail" };
  let l;
  if (it.mode === "new") {
    const p = it.pending;
    l = { id: uid(), name: (it.name || "").trim().slice(0, 80) || regionAt(p.view, p.x, p.y), view: p.view, x: p.x, y: p.y, created: date, notes: "", entries: [entry] };
    state.lesions.push(l); assignCodes();
  } else {
    l = state.lesions.find(x => x.id === it.lesionId); if (!l) return;
    l.entries.push(entry); l.created = Math.min(l.created, date);
  }
  try { await processLesion(l); } catch (e) { toast("Saved, but measuring failed: " + e.message); }
  const ok = persist();
  state.intake = null;
  openLesion(l.id, entry.id);
  toast(ok ? (it.mode === "new" ? "Spot saved and measured" : "Check-in saved and compared") : "Measured, but NOT saved: storage problem");
}

/* ---------- Spot detail ---------- */
function openLesion(id, entryId) {
  state.tab = "map"; state.lesionId = id; state.entryId = entryId || null; state.confirm = null;
  if (state.intake && state.intake.mode === "new") state.intake = null;
  state.mapPrompt = false;
  render(); playEnter(); window.scrollTo({ top: 0 }); $("#main").focus({ preventScroll: true });
}
const currentLesion = () => state.lesions.find(x => x.id === state.lesionId);
function currentEntry(l) { return l.entries.find(e => e.id === state.entryId) || latestEntry(l); }
function scoreColor(v) { return v == null ? "var(--muted)" : v >= 0.6 ? "var(--high)" : v >= 0.35 ? "var(--watch)" : "var(--low)"; }
function metricCard(k, name, score, valueHtml, explain, how) {
  return `<div class="metric"><span class="k">${k}</span><b>${name}</b><span class="score">${score == null ? "n/a" : "Score " + score.toFixed(2)}</span>
    <div class="bar" role="meter" aria-label="${name} score" aria-valuemin="0" aria-valuemax="1" aria-valuenow="${score == null ? 0 : score.toFixed(2)}"><i style="width:${score == null ? 0 : Math.max(2, score * 100)}%;background:${scoreColor(score)}"></i></div>
    <p>${valueHtml}</p>${explain ? `<p class="muted small">${explain}</p>` : ""}
    <details><summary>How was this calculated?</summary><div class="how">${how}</div></details></div>`;
}
function renderLesion() {
  const l = currentLesion(); if (!l) { state.lesionId = null; return renderMap(); }
  const e = currentEntry(l), m = e.metrics, q = e.quality, as = e.assessment || { category: "unreliable", reasons: [] };
  const sc = as.scores || (m ? abcdScores(m) : null);
  const st = scaleStatus(e.scale);
  const cmp = e.comparison;
  const reliable = reliableEntries(l);
  const ov = state.overlays;
  const tog = (k, label, sw) => `<label class="tog"><input type="checkbox" data-overlay="${k}" ${ov[k] ? "checked" : ""}>${sw ? `<span class="swatch" style="background:${sw}"></span>` : ""}${label}</label>`;
  const mm = v => m && m.mmPerPx ? ` (${(v * m.mmPerPx).toFixed(2)} mm)` : "";
  const intakeHere = state.intake && state.intake.mode === "checkin" && state.intake.lesionId === l.id;
  return `
  <section class="stack">
    <button class="btn ghost small" data-action="back-map" style="align-self:flex-start;padding-left:0">← Body map</button>
    <div class="row between" style="align-items:flex-end">
      <div class="stack-s"><span class="label eyebrow">${esc(l.code)} · ${esc(regionAt(l.view, l.x, l.y))} · tracked since ${fmtDate(l.created)}</span><h1>${esc(l.name)}</h1></div>
      ${catPill(lesionCategory(l))}
    </div>
    ${disclaimerBox()}
  </section>
  <section class="stack">
    <div class="row between"><h2>Photo history</h2><button class="btn primary small" data-action="start-checkin">Add check-in photo</button></div>
    <div class="timeline" role="group" aria-label="Photos of this spot">${l.entries.map(en => `<button class="tl-item" data-entry="${en.id}" aria-pressed="${en.id === e.id}"><img src="${en.img}" alt="Photo from ${fmtDate(en.date)}"><span class="tiny mono">${fmtShort(en.date)}</span>${catPill(en.assessment ? en.assessment.category : "unreliable")}</button>`).join("")}</div>
  </section>
  ${intakeHere ? renderIntake(state.intake) : ""}
  <section class="detail">
    <div class="stack">
      <h2>Analysis view <span class="muted small" style="font-weight:400">· ${fmtDate(e.date)}</span></h2>
      <div class="canvas-box"><canvas id="analysis-canvas" width="512" height="512" aria-label="Photo with the selected measurement overlays"></canvas></div>
      <fieldset class="toggles"><legend class="small" style="font-weight:600">Show</legend>
        <div class="seg" role="group" aria-label="Base image"><button data-action="base" data-base="original" aria-pressed="${ov.base === "original"}">Original</button><button data-action="base" data-base="corrected" aria-pressed="${ov.base === "corrected"}">Lighting-corrected</button></div>
        ${tog("mask", "Mask", "rgba(40,120,255,.45)")}${tog("contour", "Contour", "#38BDF8")}${tog("center", "Center", "#FFFFFF")}${tog("axes", "Major/minor axes", "#FBBF24")}
        ${tog("asym", "Asymmetry map", "rgba(255,110,40,.7)")}${tog("feret", "Max diameter", "#F472B6")}${tog("colors", "Color groups", null)}${e.scale && e.scale.line ? tog("scale", "Scale line", "#FDE047") : ""}
      </fieldset>
      ${ov.colors && m ? `<div class="row tiny">${COLOR_GROUPS.map((c, k) => `<span class="row" style="gap:4px"><span class="swatch" style="background:rgb(${c.rgb})"></span>${c.name} ${(m.colorShares[k] * 100).toFixed(0)}%</span>`).join("")}</div>` : ""}
      <div class="panel stack-s"><div class="row between"><h3>Photo quality</h3><span class="pill ${q.status === "pass" ? "cat-routine" : q.status === "warn" ? "cat-recheck" : "cat-evaluate"}">${q.status === "pass" ? "Good" : q.status === "warn" ? "Warnings" : "Not reliable"} · ${q.score}/100</span></div>
        <ul class="checklist">${qualityList(q)}</ul></div>
    </div>
    <div class="stack">
      <div class="result-box cat-${as.category}">
        <span class="label">Result for this photo</span>
        <h3>${CATEGORY[as.category].label}</h3>
        <ul class="reasons small">${as.reasons.map(r => `<li>${esc(r)}</li>`).join("")}</ul>
        <p class="small">${as.category === "evaluate" ? "Visible changes or symptoms were recorded. Consider having this spot evaluated by a dermatologist or your doctor, and bring the visit report." : as.category === "recheck" ? "Take another photo in 2 to 4 weeks, or sooner if you notice a change." : as.category === "unreliable" ? "Retake the photo, following the quality advice on the left." : "Keep photographing this spot about once a month."} This tool cannot determine whether a spot is cancerous.</p>
      </div>
      ${m ? `<div class="metric-cards">
        ${metricCard("A", "Asymmetry", sc.A, `About <b>${(m.asymIndex * 100).toFixed(1)}%</b> of the reflected spot area failed to overlap (folded along the long axis: ${(m.asymMajor * 100).toFixed(1)}%, along the short axis: ${(m.asymMinor * 100).toFixed(1)}%).`, "",
          `<p>The outline's principal axes come from image moments: <span class="formula">θ = ½·atan2(2μ11, μ20 − μ02)</span>. Every spot pixel is reflected across each axis; reflected pixels that land outside the spot count as non-overlap.</p><p>Index = average non-overlap of the two folds. Score rule: ${SCORE_RULES.A}.</p>`)}
        ${metricCard("B", "Border", sc.B, `Irregularity <b>${m.irregularity.toFixed(2)}</b> (a perfect circle is 1.00). Perimeter ${m.perimeterPx.toFixed(0)} px${mm(m.perimeterPx)}, area ${m.areaPx} px.`, "",
          `<p>The outline is traced pixel by pixel (Moore-neighbor tracing). Perimeter P sums the steps (1 for straight, √2 for diagonal). Irregularity = <span class="formula">P² / (4π·Area)</span>, the isoperimetric ratio, after removing the tracing's measured 3.5% overestimate.</p><p>Score rule: ${SCORE_RULES.B}.</p>`)}
        ${metricCard("C", "Color", sc.C, `Detected groups: <b>${m.colorGroups.map(g => `${g.name} ${(g.share * 100).toFixed(0)}%`).join(", ") || "none"}</b>. Color spread (Lab SD): ${m.labSpread.toFixed(1)}.`, "",
          `<p>Each spot pixel (after lighting correction) is converted from sRGB to CIELAB and assigned to the nearest of six reference colors by color distance ΔE. A group counts if it covers at least 6% of the spot.</p><p>Score rule: ${SCORE_RULES.C}.</p>`)}
        ${metricCard("D", "Diameter", sc.D, m.diameterMm ? `Estimated maximum width <b>${m.diameterMm.toFixed(1)} mm</b>. Scale: ${esc(st.label)}.` : `Unavailable: no scale. The longest width is ${m.feretPx.toFixed(0)} pixels, which cannot be converted to millimetres.`, st.key === "estimated" ? "Estimated from a typed photo width, so treat it as approximate." : "",
          `<p>Maximum Feret diameter: the longest distance between two outline points, found on the convex hull (monotone-chain algorithm).</p><p>Millimetres = pixels × mm-per-pixel. Mm-per-pixel comes from a line you draw across an object of known length (calibrated) or from a photo width you type (estimated).</p><p>Score rule: ${SCORE_RULES.D}.</p>`)}
        ${metricCard("E", "Evolution", cmp ? clamp01(cmp.overall / 50) : null, cmp ? `Compared with ${fmtDate(cmp.prevDate)}: area <b>${signed(cmp.areaChangePct)}</b>, diameter <b>${signed(cmp.diameterChangePct)}</b>, border irregularity <b>${signed(cmp.borderChangePct)}</b>, asymmetry ${signed(cmp.asymmetryChange * 100, 1, " pts")}. New color group: ${esc(cmp.colorsAdded.join(", ") || "none")}. Change score <b>${cmp.overall.toFixed(0)}/100</b>.` : (isReliable(e) && reliable[0] === e ? "This is the first reliable photo of this spot. Add a check-in photo later to measure change." : "No earlier reliable photo to compare with."), "",
          `<p>Shown as change score ÷ 50 so that 50 or more fills the bar. See the evolution section below for the full calculation.</p>`)}
      </div>` : `<div class="panel"><p>No spot could be measured in this photo.</p></div>`}
    </div>
  </section>
  ${reliable.length >= 2 && isReliable(e) && reliable[0] !== e ? renderEvolutionShell() : ""}
  ${reliable.length >= 2 ? renderTrend(l) : ""}
  ${renderDucklingPanel(l.id)}
  <section class="grid2">
    <div class="panel stack">
      <h3>Notes for your doctor</h3>
      <label class="sr-only" for="lesion-notes">Notes for your doctor</label>
      <textarea id="lesion-notes" maxlength="2000" placeholder="For example: first noticed after summer; catches on my bag strap.">${esc(l.notes || "")}</textarea>
      <div class="row"><button class="btn" data-action="save-notes">Save notes</button></div>
    </div>
    <div class="panel stack">
      <h3>Manage</h3>
      <div class="field"><label for="lesion-name">Name</label><div class="row" style="flex-wrap:nowrap"><input type="text" id="lesion-name" maxlength="80" value="${esc(l.name)}"><button class="btn" data-action="rename">Rename</button></div></div>
      ${l.entries.length > 1 ? (state.confirm === "delete-entry" ? `<div class="confirm"><span>Delete the photo from ${fmtDate(e.date)}?</span><button class="btn danger small" data-action="delete-entry">Delete photo</button><button class="btn small" data-action="cancel-confirm">Keep</button></div>` : `<button class="btn small" data-action="ask" data-confirm="delete-entry" style="align-self:flex-start">Delete the selected photo</button>`) : ""}
      ${state.confirm === "delete-lesion" ? `<div class="confirm"><span>Delete ${esc(l.code)} and all ${l.entries.length} photos?</span><button class="btn danger small" data-action="delete-lesion">Delete spot</button><button class="btn small" data-action="cancel-confirm">Keep</button></div>` : `<button class="btn danger small" data-action="ask" data-confirm="delete-lesion" style="align-self:flex-start">Delete this spot</button>`}
    </div>
  </section>`;
}
function renderEvolutionShell() {
  return `<section class="panel stack" id="evolution">
    <div class="row between"><h2>Evolution: aligned comparison</h2>
      <div class="seg" role="group" aria-label="Compare with"><button data-action="compare-mode" data-mode="previous" aria-pressed="${state.compareMode === "previous"}">Previous photo</button><button data-action="compare-mode" data-mode="first" aria-pressed="${state.compareMode === "first"}">First photo</button></div></div>
    <div id="compare-body"><div class="row"><span class="spinner"></span><span class="muted">Aligning photos…</span></div></div>
  </section>`;
}
function compareBodyHTML(older, newer, c) {
  const comp = c.components, rows = [
    ["Area", signed(c.areaChangePct), c.calibrated ? "calibrated (mm²)" : "assumes same camera distance"],
    ["Maximum diameter", signed(c.diameterChangePct), c.calibrated ? "calibrated (mm)" : "assumes same camera distance"],
    ["Asymmetry index", signed(c.asymmetryChange * 100, 1, " pts"), "difference in % non-overlap"],
    ["Border irregularity", signed(c.borderChangePct), "relative change of P²/4πA"],
    ["Color groups", c.colorsAdded.length || c.colorsRemoved.length ? `${c.colorsAdded.length ? "+" + c.colorsAdded.join(", ") : ""}${c.colorsAdded.length && c.colorsRemoved.length ? "; " : ""}${c.colorsRemoved.length ? "−" + c.colorsRemoved.join(", ") : ""}` : "no change", "≥ 6% share counts as present"],
    ["Color distribution distance", c.colorDistance.toFixed(3), "Hellinger distance, 0 = identical"],
    ["Mean color shift", "ΔE " + c.meanColorShift.toFixed(1), "after matching skin color between photos"],
    ["Shape overlap (IoU)", c.shapeIoU.toFixed(3), "after scaling to equal area; 1 = same shape"],
    ["Rotation corrected", c.rotationReliable ? c.rotationDeg.toFixed(0) + "°" : "n/a", c.rotationReliable ? "found by alignment search" : "spot is nearly round"],
    ["Exposure gains (R, G, B)", c.gains.map(g => g.toFixed(2)).join(", "), "multipliers applied to the newer photo"]
  ];
  return `<p class="small muted">${fmtDate(older.date)} → ${fmtDate(newer.date)} (${Math.round((newer.date - older.date) / DAY)} days). Both photos are centered on the spot, rotated by its main axis, scaled ${c.calibrated ? "to millimetres" : "as taken"}, and color-matched using the surrounding skin.</p>
  <div class="compare-grid">
    <figure><canvas id="cmp-old" width="128" height="128"></canvas><figcaption>Older, aligned</figcaption></figure>
    <figure><canvas id="cmp-new" width="128" height="128"></canvas><figcaption>Newer, aligned and color-matched</figcaption></figure>
    <figure><canvas id="cmp-diff" width="128" height="128"></canvas><figcaption><span class="swatch" style="background:#F08A24"></span> only in newer · <span class="swatch" style="background:#3B82F6"></span> only in older</figcaption></figure>
  </div>
  <div class="grid2">
    <div class="table-wrap"><table><thead><tr><th>Measurement</th><th class="num">Change</th><th>Note</th></tr></thead><tbody>${rows.map(r => `<tr><td>${r[0]}</td><td class="num">${esc(r[1])}</td><td class="small muted">${r[2]}</td></tr>`).join("")}</tbody></table></div>
    <div class="stack-s">
      <div class="row between"><h3>Visual change score</h3><span class="pill ${c.level === "notable" ? "cat-evaluate" : c.level === "moderate" ? "cat-recheck" : "cat-routine"}">${c.overall.toFixed(0)}/100 · ${c.level}</span></div>
      <div class="comp-bars">${Object.keys(CHANGE_WEIGHTS).map(k => `<div class="comp-bar"><span>${k[0].toUpperCase() + k.slice(1)} <span class="tiny muted">×${CHANGE_WEIGHTS[k]}</span></span><span class="track"><i style="width:${(comp[k] * 100).toFixed(1)}%"></i></span><span class="mono tiny" style="text-align:right">${comp[k].toFixed(2)}</span></div>`).join("")}</div>
      ${c.notes.length ? `<ul class="reasons small muted">${c.notes.map(n => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
      <details><summary>How was this calculated?</summary><div class="how">
        <p><b>Lighting:</b> each photo's lighting gradient is removed with a least-squares plane fit; then per-channel gains make the newer photo's skin color match the older one.</p>
        <p><b>Alignment:</b> both spots are resampled into a shared frame centered on each centroid and rotated by each principal axis. Because an axis has no direction, θ and θ+180° are tried, each with a ±12° search in 3° steps; the rotation with the highest mask overlap (IoU) wins. Shape overlap is measured after scaling to equal area, so growth and shape change are separated.</p>
        <p><b>Score:</b> each change is normalized to 0–1 and weighted: ${Object.keys(CHANGE_RULES).map(k => `${k} (${CHANGE_RULES[k]})`).join("; ")}. 15+ is "moderate", 35+ is "notable".</p>
        <p>These weights and thresholds were chosen by hand for this prototype and are not clinically validated.</p>
      </div></details>
    </div>
  </div>`;
}
const TREND_METRICS = {
  diameter: { label: "Maximum diameter", get: (e, calAll) => calAll ? e.metrics.diameterMm : e.metrics.feretPx, unit: calAll => calAll ? "mm" : "px", ref: calAll => calAll ? 6 : null },
  area: { label: "Area", get: (e, calAll) => calAll ? e.metrics.areaMm2 : e.metrics.areaPx, unit: calAll => calAll ? "mm²" : "px" },
  asym: { label: "Asymmetry index", get: e => e.metrics.asymIndex * 100, unit: () => "%" },
  border: { label: "Border irregularity", get: e => e.metrics.irregularity, unit: () => "ratio" },
  change: { label: "Change score vs previous", get: e => e.comparison ? e.comparison.overall : 0, unit: () => "/100", ref: () => 35 }
};
function renderTrend(l) {
  const rel = reliableEntries(l), calAll = rel.every(e => e.metrics.mmPerPx);
  const M = TREND_METRICS[state.trendMetric];
  const pts = rel.map(e => ({ t: e.date, v: M.get(e, calAll) }));
  return `<section class="panel stack">
    <div class="row between"><h2>Measurements over time</h2>
      <div class="field" style="min-width:200px"><label class="sr-only" for="trend-metric">Metric</label><select id="trend-metric">${Object.entries(TREND_METRICS).map(([k, v]) => `<option value="${k}" ${k === state.trendMetric ? "selected" : ""}>${v.label}</option>`).join("")}</select></div></div>
    ${lineChart(pts, M.unit(calAll), M.ref ? M.ref(calAll) : null)}
    ${!calAll && (state.trendMetric === "diameter" || state.trendMetric === "area") ? `<p class="small muted">Not every photo has a scale, so size is shown in pixels and only compares fairly when photos were taken from the same distance.</p>` : ""}
    <div class="table-wrap"><table><thead><tr><th>Date</th><th class="num">Diameter</th><th class="num">Asym.</th><th class="num">Border</th><th class="num">Colors</th><th class="num">Change</th><th>Quality</th><th>Scale</th></tr></thead><tbody>
      ${l.entries.map(e => { const m = e.metrics; return `<tr><td class="mono">${fmtShort(e.date)}</td><td class="num">${m ? (m.diameterMm ? m.diameterMm.toFixed(1) + " mm" : m.feretPx.toFixed(0) + " px") : "—"}</td><td class="num">${m ? (m.asymIndex * 100).toFixed(1) + "%" : "—"}</td><td class="num">${m ? m.irregularity.toFixed(2) : "—"}</td><td class="num">${m ? m.nGroups : "—"}</td><td class="num">${e.comparison ? e.comparison.overall.toFixed(0) : "—"}</td><td>${e.quality.status}</td><td class="small">${scaleStatus(e.scale).key}</td></tr>`; }).join("")}
    </tbody></table></div>
  </section>`;
}
function lineChart(pts, unit, ref) {
  if (pts.length < 2) return "";
  const W = 600, H = 220, pl = 50, pr = 18, pt = 26, pb = 30;
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t, span = Math.max(DAY, t1 - t0);
  const vmax = Math.max(...pts.map(p => p.v), ref || 0) * 1.15 || 1;
  const step = niceStep(vmax / 4), ymax = Math.ceil(vmax / step) * step;
  const X = t => pl + (t - t0) / span * (W - pl - pr), Y = v => pt + (1 - v / ymax) * (H - pt - pb);
  const ticks = []; for (let v = 0; v <= ymax + 1e-9; v += step) ticks.push(v);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${X(p.t).toFixed(1)} ${Y(p.v).toFixed(1)}`).join(" ");
  const fmt = v => v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(0) : v.toFixed(step < 1 ? 1 : 0);
  return `<div class="chart-wrap"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Line chart, ${pts.length} measurements">
    ${ticks.map(v => `<line x1="${pl}" x2="${W - pr}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--line)"/><text x="${pl - 8}" y="${Y(v) + 4}" text-anchor="end" font-size="11" fill="var(--muted)" font-family="var(--f-mono)">${fmt(v)}</text>`).join("")}
    ${ref ? `<line x1="${pl}" x2="${W - pr}" y1="${Y(ref)}" y2="${Y(ref)}" stroke="var(--high)" stroke-dasharray="5 4"/><text x="${W - pr}" y="${Y(ref) - 6}" text-anchor="end" font-size="11" fill="var(--high)" font-family="var(--f-mono)">${ref} ${unit}</text>` : ""}
    <path d="${line} L${X(t1).toFixed(1)} ${Y(0)} L${X(t0).toFixed(1)} ${Y(0)} Z" fill="var(--accent)" fill-opacity=".09"/>
    <path d="${line}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round"/>
    ${pts.map((p, i) => `<circle cx="${X(p.t)}" cy="${Y(p.v)}" r="${i === pts.length - 1 ? 5.5 : 4}" fill="${i === pts.length - 1 ? "var(--accent)" : "var(--surface)"}" stroke="var(--accent)" stroke-width="2"><title>${fmtDate(p.t)}: ${p.v.toFixed(2)} ${unit}</title></circle><text x="${X(p.t)}" y="${H - 9}" text-anchor="${i === 0 ? "start" : i === pts.length - 1 ? "end" : "middle"}" font-size="11" fill="var(--muted)" font-family="var(--f-mono)">${fmtShort(p.t)}</text>`).join("")}
    <text x="4" y="12" font-size="11" fill="var(--muted)" font-family="var(--f-mono)">${unit}</text>
  </svg></div>`;
}
function niceStep(raw) { const p = Math.pow(10, Math.floor(Math.log10(raw || 1))); const n = raw / p; return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p; }

/* ---------- Risk profile ---------- */
function renderProfile() {
  const p = state.profile;
  return `
  <section class="stack page-head">
    <span class="label eyebrow">Risk profile</span>
    <h1>What raises your baseline risk?</h1>
    <p class="lead">These are factors dermatologists ask about. Your answers suggest how closely to watch your skin and appear in your visit report. They never change how a photo is measured, and no answer here means you do or don't have melanoma.</p>
  </section>
  <section class="grid2" style="grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr))">
    <form class="profile-form" id="profile-form" novalidate>
      ${QUESTIONS.map((q, qi) => `<fieldset class="q"><legend><span class="q-index" aria-hidden="true">${String(qi + 1).padStart(2, "0")}</span>${q.q}</legend>${q.hint ? `<span class="hint">${q.hint}</span>` : ""}
        <div class="opts">${q.opts.map(([v, t]) => `<label class="opt"><input type="radio" name="${q.k}" value="${esc(v)}" ${p[q.k] === v ? "checked" : ""}> ${t}</label>`).join("")}</div></fieldset>`).join("")}
    </form>
    <div class="stack" id="profile-result">${profileResultHTML()}</div>
  </section>`;
}
function profileResultHTML() {
  const r = profileResult(state.profile);
  return `<div class="stack summary-card">
    <span class="label">${r.answered} of ${QUESTIONS.length} answered${state.profile.example ? " · example answers" : ""}</span>
    <h2>${r.answered ? r.label : "Not started"}</h2>
    ${r.answered ? `<div style="--t1:${(2 / 9 * 100).toFixed(1)}%;--t2:${(5 / 9 * 100).toFixed(1)}%" class="stack-s">
        <div class="band-meter" role="meter" aria-label="Risk factor points" aria-valuemin="0" aria-valuemax="9" aria-valuenow="${r.pts}" aria-valuetext="${r.pts} points, ${r.label}"><span class="mark" style="left:${Math.min(100, r.pts / 9 * 100).toFixed(1)}%"></span></div>
        <div class="band-labels"><span>Average</span><span>Somewhat raised</span><span>Higher</span></div></div>` : ""}
    <p>${r.answered ? r.advice : "Answer the questions. Results update as you go."}</p>
    ${r.factors.length ? `<div><b class="small">Factors you reported</b><ul class="reasons small">${r.factors.map(f => `<li>${esc(f.text)}</li>`).join("")}</ul></div>` : ""}
    ${r.dark ? `<p class="small" style="background:var(--accent-soft);padding:10px 12px;border-radius:8px">Melanoma is less common in darker skin but is more often found late. Check your palms, the soles of your feet, under your nails, and inside your mouth.</p>` : ""}
    ${r.answered ? `<button class="btn small" data-action="reset-profile" style="align-self:flex-start">Clear answers</button>` : ""}
  </div>
  <p class="small muted">Points per answer reflect well-known risk factors (skin type, mole count, sunburns, personal and family history). They show which factors matter more, not a probability.</p>`;
}

/* ---------- Visit report ---------- */
function renderReport() {
  const L = [...state.lesions].sort(byPriority);
  const pr = profileResult(state.profile);
  const answered = QUESTIONS.filter(q => state.profile[q.k] != null && q.opts.find(o => o[0] === state.profile[q.k]));
  return `
  <section class="stack no-print page-head">
    <span class="label eyebrow">Visit report</span>
    <h1>An organized record to show a healthcare professional</h1>
    <p class="lead">Each spot is listed by priority with its photos, measurements, changes, symptoms, photo quality and scale status. No name or contact details are included.</p>
    <div class="stack report-controls"><div class="row">${STANDALONE ? `<button class="btn primary" data-action="print">Print visit report</button><span class="small muted">Choose “Save as PDF” in the print dialog to keep a copy.</span>` : `<span class="small muted">Printing is blocked inside this embedded preview. Open the app file directly in a browser to print or save the report as a PDF, or copy the text summary below.</span>`}
      <button class="btn" data-action="copy-report">Copy text summary</button></div>
    <div class="field"><label for="doctor-notes">Questions and notes for the appointment</label><textarea id="doctor-notes" maxlength="4000" placeholder="For example: Should the shoulder spot be looked at with a dermatoscope? How often should I have a skin check?">${esc(state.settings.doctorNotes || "")}</textarea><span class="hint">Saved on this device and printed in the report.</span></div></div>
  </section>
  <div class="report-divider no-print" aria-hidden="true">Report preview</div>
  <article class="report" id="report">
    <div class="report-head"><div><h2>Skin-spot visit report</h2><p class="small muted">Patient-recorded with Dermalytix, an educational student prototype. Not a diagnosis.</p></div>
      <div class="mono small" style="text-align:right">Prepared ${fmtDate(Date.now())}<br>${L.length} spot${L.length === 1 ? "" : "s"} · ${L.reduce((s, l) => s + l.entries.length, 0)} photos</div></div>
    <p class="small"><b>Important:</b> ${DISCLAIMER} Measurements come from smartphone photos using hand-set thresholds and may be wrong.</p>
    <section class="stack"><h3>Risk-profile responses</h3>
      ${answered.length ? `<dl class="kv">${answered.map(q => `<dt>${esc(q.q)}</dt><dd>${esc(q.opts.find(o => o[0] === state.profile[q.k])[1])}</dd>`).join("")}</dl>
      <p class="small"><b>Major reported factors:</b> ${pr.factors.length ? pr.factors.map(f => esc(f.text)).join("; ") : "none"}. Baseline: ${pr.label.toLowerCase()}.</p>` : `<p class="muted small">Risk profile not completed.</p>`}
    </section>
    <section class="stack"><h3>Spots by priority</h3>
      ${L.length ? `<div class="table-wrap"><table><thead><tr><th>ID</th><th>Location</th><th>First tracked</th><th>Photos</th><th>Latest status</th></tr></thead><tbody>
        ${L.map(l => `<tr><td class="mono">${esc(l.code)}</td><td>${esc(l.name)} <span class="muted small">(${esc(regionAt(l.view, l.x, l.y))}, ${l.view})</span></td><td class="mono">${fmtShort(l.created)}</td><td class="num">${l.entries.length}</td><td>${catPill(lesionCategory(l))}</td></tr>`).join("")}</tbody></table></div>` : `<p class="muted">No spots tracked yet.</p>`}
    </section>
    ${L.map(reportLesion).join("")}
    <section class="stack"><h3>Questions and notes</h3>
      <p class="small" style="white-space:pre-wrap">${esc(state.settings.doctorNotes || "None written.")}</p>
    </section>
  </article>`;
}
function reportLesion(l) {
  const latest = latestEntry(l), rel = reliableEntries(l);
  const prev = latest && latest.comparison ? l.entries.find(e => e.id === latest.comparison.prevId) : (rel.length > 1 ? rel[rel.length - 2] : null);
  const m = latest.metrics, sc = m ? abcdScores(m) : null, c = latest.comparison, as = latest.assessment;
  const sy = Object.entries(latest.symptoms || {}).filter(([, v]) => v).map(([k]) => ({ isNew: "new in the last few months", changed: "user noticed a change", itches: "itching", bleeds: "bleeding or crusting", sore: "sore that won't heal" }[k]));
  const st = scaleStatus(latest.scale);
  return `<section class="lesion-card">
    <div class="row between"><h3 style="border:0;padding:0">${esc(l.code)} · ${esc(l.name)}</h3>${catPill(lesionCategory(l))}</div>
    <dl class="kv small"><dt>Location</dt><dd>${esc(regionAt(l.view, l.x, l.y))} (${l.view} view)</dd><dt>First tracked</dt><dd>${fmtDate(l.created)}</dd>
      <dt>Latest photo</dt><dd>${fmtDate(latest.date)} · quality ${latest.quality.status} (${latest.quality.score}/100) · scale ${st.label.toLowerCase()}</dd>
      <dt>Symptoms reported</dt><dd>${sy.length ? esc(sy.join(", ")) : "none"}</dd>
      <dt>User-observed change</dt><dd>${latest.symptoms && latest.symptoms.changed ? "Yes" : "No"}</dd>
      <dt>Status reasons</dt><dd>${as ? as.reasons.map(esc).join(" ") : "—"}</dd></dl>
    <div class="photo-pair">${prev ? `<figure><img src="${prev.img}" alt="Earlier photo of ${esc(l.code)}"><figcaption>${fmtDate(prev.date)}</figcaption></figure>` : ""}<figure><img src="${latest.img}" alt="Latest photo of ${esc(l.code)}"><figcaption>${fmtDate(latest.date)} (latest)</figcaption></figure></div>
    ${m ? `<div class="table-wrap"><table><thead><tr><th>ABCD measurement (latest)</th><th class="num">Value</th><th class="num">Score</th></tr></thead><tbody>
      <tr><td>A · Asymmetry (non-overlap)</td><td class="num">${(m.asymIndex * 100).toFixed(1)}%</td><td class="num">${sc.A.toFixed(2)}</td></tr>
      <tr><td>B · Border irregularity (circle = 1.00)</td><td class="num">${m.irregularity.toFixed(2)}</td><td class="num">${sc.B.toFixed(2)}</td></tr>
      <tr><td>C · Color groups</td><td class="num">${esc(m.colorGroups.map(g => g.name).join(", "))}</td><td class="num">${sc.C.toFixed(2)}</td></tr>
      <tr><td>D · Maximum diameter</td><td class="num">${m.diameterMm ? m.diameterMm.toFixed(1) + " mm" : "unavailable"}</td><td class="num">${sc.D == null ? "n/a" : sc.D.toFixed(2)}</td></tr></tbody></table></div>` : `<p class="small muted">The latest photo could not be measured.</p>`}
    ${c ? `<div class="table-wrap"><table><thead><tr><th>Change since ${fmtDate(c.prevDate)}</th><th class="num">Value</th></tr></thead><tbody>
      <tr><td>Area</td><td class="num">${signed(c.areaChangePct)}</td></tr><tr><td>Maximum diameter</td><td class="num">${signed(c.diameterChangePct)}</td></tr>
      <tr><td>Asymmetry index</td><td class="num">${signed(c.asymmetryChange * 100, 1, " pts")}</td></tr><tr><td>Border irregularity</td><td class="num">${signed(c.borderChangePct)}</td></tr>
      <tr><td>New color groups</td><td class="num">${esc(c.colorsAdded.join(", ") || "none")}</td></tr><tr><td>Visual change score</td><td class="num">${c.overall.toFixed(0)}/100 (${c.level})</td></tr>
      <tr><td>Size comparison basis</td><td class="num">${c.calibrated ? "calibrated" : "same distance assumed"}</td></tr></tbody></table></div>` : `<p class="small muted">No earlier reliable photo to compare.</p>`}
    <p class="small"><b>Timeline:</b> ${l.entries.map(e => `${fmtShort(e.date)} (${e.assessment ? CATEGORY[e.assessment.category].short.toLowerCase() : "—"})`).join(" → ")}</p>
    ${l.notes ? `<p class="small"><b>Patient notes:</b> ${esc(l.notes)}</p>` : ""}
  </section>`;
}
function reportText() {
  const L = [...state.lesions].sort(byPriority), pr = profileResult(state.profile), out = [];
  out.push("DERMALYTIX VISIT REPORT (educational student prototype, not a diagnosis)", "Prepared " + fmtDate(Date.now()), "");
  out.push("RISK FACTORS: " + (pr.factors.length ? pr.factors.map(f => f.text).join("; ") : "none reported") + ` (${pr.label.toLowerCase()})`, "");
  for (const l of L) {
    const e = latestEntry(l), m = e.metrics, c = e.comparison;
    out.push(`${l.code} ${l.name} (${regionAt(l.view, l.x, l.y)}, ${l.view}) - ${CATEGORY[lesionCategory(l)].label}`);
    out.push(`  First tracked ${fmtDate(l.created)}; ${l.entries.length} photo(s); latest ${fmtDate(e.date)}; quality ${e.quality.status}; scale ${scaleStatus(e.scale).label.toLowerCase()}`);
    if (m) out.push(`  A ${(m.asymIndex * 100).toFixed(1)}% | B ${m.irregularity.toFixed(2)} | C ${m.colorGroups.map(g => g.name).join(", ")} | D ${m.diameterMm ? m.diameterMm.toFixed(1) + " mm" : "unavailable"}`);
    if (c) out.push(`  Since ${fmtDate(c.prevDate)}: area ${signed(c.areaChangePct)}, diameter ${signed(c.diameterChangePct)}, border ${signed(c.borderChangePct)}, new colors ${c.colorsAdded.join(", ") || "none"}, change score ${c.overall.toFixed(0)}/100`);
    if (e.assessment) e.assessment.reasons.forEach(r => out.push("  - " + r));
    if (l.notes) out.push("  Notes: " + l.notes);
    out.push("");
  }
  if (state.settings.doctorNotes) out.push("QUESTIONS AND NOTES", state.settings.doctorNotes);
  return out.join("\n");
}

/* ---------- How it works ---------- */
function renderMethod() {
  const withPhotos = state.lesions.filter(l => reliableEntries(l).length);
  const sel = withPhotos.find(l => l.id === state.methodLesionId) || withPhotos[0];
  const e = sel ? reliableEntries(sel).slice(-1)[0] : null;
  const m = e && e.metrics, c = e && e.comparison, a = e && e.assessment;
  const pr = profileResult(state.profile);
  const dl = rows => `<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>`;
  return `
  <section class="stack page-head">
    <span class="label eyebrow">How it works</span>
    <h1>From a phone photo to an explained result</h1>
    <p class="lead">Every number in Dermalytix comes from the pipeline below, running in your browser. Pick a spot to see its real intermediate values.</p>
    ${disclaimerBox()}
  </section>
  ${sel ? `<section class="stack">
    <div class="row between"><h2>Pipeline for ${esc(sel.code)} · ${esc(sel.name)}</h2>
      <div class="field" style="min-width:220px"><label class="sr-only" for="method-lesion">Spot</label><select id="method-lesion">${withPhotos.map(l => `<option value="${l.id}" ${l === sel ? "selected" : ""}>${esc(l.code + " " + l.name)}</option>`).join("")}</select></div></div>
    <p class="small muted">Latest reliable photo, ${fmtDate(e.date)}.</p>
    <div class="pipeline tech-grid">
      <div class="stage"><span class="n">1 · Photo</span><canvas id="st-photo" width="256" height="256"></canvas>${dl([["Size", `${WORK}×${WORK} px`], ["Scale", scaleStatus(e.scale).key], ["mm / px", m.mmPerPx ? m.mmPerPx.toFixed(4) : "—"]])}</div>
      <div class="stage"><span class="n">2 · Quality check</span>${dl(e.quality.checks.map(q => [esc(q.label), `<span class="q-${q.status}">${q.status}</span>`]))}<p class="tiny muted">Score ${e.quality.score}/100</p></div>
      <div class="stage"><span class="n">3 · Lighting correction</span><canvas id="st-corrected" width="256" height="256"></canvas>${dl([["Plane fit", "least squares"], ["Gradient", ((e.quality.checks.find(q => q.id === "lighting") || {}).value || "—")]])}</div>
      <div class="stage"><span class="n">4 · Segmentation</span><canvas id="st-mask" width="256" height="256"></canvas>${dl([["Otsu threshold", m.threshold], ["Spot area", m.areaPx + " px"], ["Of frame", (m.areaFrac * 100).toFixed(1) + "%"]])}</div>
      <div class="stage"><span class="n">5 · Contour</span><canvas id="st-contour" width="256" height="256"></canvas>${dl([["Perimeter", m.perimeterPx.toFixed(0) + " px"], ["Max width", m.feretPx.toFixed(0) + " px"], ["Axes", `${m.majorLenPx.toFixed(0)} × ${m.minorLenPx.toFixed(0)} px`]])}</div>
      <div class="stage"><span class="n">6 · ABCD measurement</span>${dl([["A asymmetry", (m.asymIndex * 100).toFixed(1) + "%"], ["B irregularity", m.irregularity.toFixed(2)], ["C groups", m.nGroups], ["C spread", m.labSpread.toFixed(1)], ["D diameter", m.diameterMm ? m.diameterMm.toFixed(1) + " mm" : "unavailable"]])}</div>
      <div class="stage"><span class="n">7 · Longitudinal comparison</span>${c ? dl([["vs", fmtShort(c.prevDate)], ["Area", signed(c.areaChangePct)], ["Shape IoU", c.shapeIoU.toFixed(3)], ["Color ΔE", c.meanColorShift.toFixed(1)], ["Change score", c.overall.toFixed(0) + "/100"]]) : `<p class="small muted">No earlier reliable photo of this spot.</p>`}</div>
      <div class="stage"><span class="n">8 · Symptoms and risk context</span>${dl([["Symptoms", Object.keys(e.symptoms || {}).filter(k => e.symptoms[k]).join(", ") || "none"], ["Risk baseline", pr.answered ? pr.band : "not set"]])}<p class="tiny muted">Risk context is shown alongside results; it does not change measurements.</p></div>
      <div class="stage"><span class="n">9 · Recommendation category</span><div>${catPill(a.category)}</div><p class="tiny">${esc(CATEGORY[a.category].label)}</p></div>
    </div>
  </section>` : `<p class="muted">Add a spot with a reliable photo to see the pipeline with real values.</p>`}
  <section class="grid2">
    <div class="panel stack"><h3>Algorithms, written from scratch</h3>
      <div class="table-wrap"><table><thead><tr><th>Step</th><th>Algorithm</th><th>Function</th></tr></thead><tbody>
        <tr><td>Lighting</td><td>Least-squares plane fit with outlier rejection</td><td><code>fitIlluminationPlane</code></td></tr>
        <tr><td>Segmentation</td><td>Otsu's threshold; stack-based connected components; hole filling</td><td><code>otsuThreshold</code>, <code>selectCentralComponent</code></td></tr>
        <tr><td>Outline</td><td>Moore-neighbor contour tracing; monotone-chain convex hull</td><td><code>traceContour</code>, <code>convexHull</code></td></tr>
        <tr><td>A</td><td>Second-order image moments; mirror-fold overlap</td><td><code>shapeMoments</code>, <code>mirrorAsymmetry</code></td></tr>
        <tr><td>B</td><td>Isoperimetric ratio P²/4πA</td><td><code>analyzeImage</code></td></tr>
        <tr><td>C</td><td>sRGB → CIELAB; nearest reference color by ΔE</td><td><code>rgbToLab</code>, <code>colorAnalysis</code></td></tr>
        <tr><td>D</td><td>Maximum Feret diameter; line calibration</td><td><code>maxFeret</code>, <code>calibrateFromLine</code></td></tr>
        <tr><td>Quality</td><td>Sobel edge sharpness; exposure, clipping, contrast checks</td><td><code>edgeSharpness</code></td></tr>
        <tr><td>E</td><td>Skin-based color matching; principal-axis alignment with IoU search; Hellinger distance</td><td><code>compareAnalyses</code></td></tr>
        <tr><td>Outlier</td><td>Leave-one-out robust z-scores (median/MAD)</td><td><code>uglyDuckling</code></td></tr>
        <tr><td>Card</td><td>Adaptive threshold; marker decoding; homography (DLT); perspective rectification; least-squares colour correction</td><td><code>detectCard</code>, <code>fitHomography</code>, <code>processCardPhoto</code></td></tr>
        <tr><td>Import</td><td>Whitelist schema validation</td><td><code>validateBackup</code></td></tr>
      </tbody></table></div></div>
    <div class="stack">
      <div class="panel stack-s"><h3>What Dermalytix can do</h3><ul class="reasons small"><li>Keep a dated, organized photo history for each spot on a body map.</li><li>Measure visible shape, border, color and size features in a repeatable way.</li><li>Align photos taken on different days and report what changed, with numbers.</li><li>Warn when a photo is too poor to measure.</li><li>Produce a report you can show a healthcare professional.</li></ul></div>
      <div class="panel stack-s"><h3>What it cannot do</h3><ul class="reasons small"><li>Determine whether any spot is cancerous, or rule cancer out.</li><li>Replace a skin exam, dermoscopy or biopsy by a professional.</li><li>See texture, elevation or anything below the skin surface.</li><li>Guarantee accuracy: thresholds and weights were set by hand and are not clinically validated.</li></ul></div>
      <div class="panel stack-s"><h3>Why processing stays on the device</h3><p class="small">Skin photos are sensitive health information. Running every algorithm in the browser means no server ever receives them, the app works without an account, and it can run offline.</p></div>
    </div>
  </section>
  <section class="panel stack"><h3>Known limitations</h3><ul class="reasons small">
    <li>Thresholding assumes one spot darker than the skin around it. Hair, tattoos, several nearby spots or very light spots can confuse it.</li>
    <li>Color groups and thresholds were tuned on lighter skin. Results on darker skin may be less reliable, and this has not been tested.</li>
    <li>With the calibration card, camera tilt (perspective), scale and colour are corrected from the card. Without it, alignment corrects only position, rotation and scale, so photograph straight on.</li>
    <li>The card is flat; on curved skin (shoulder, arm) measurements are less accurate. Home printers vary, so colours are consistent between photos taken with the same card rather than exact.</li>
    <li>Without a scale in both photos, size change assumes the same camera distance.</li>
    <li>Data is stored unencrypted in this browser. See Privacy &amp; data.</li></ul></section>
  <section class="panel stack" id="tests">
    <div class="row between"><h2>Validation tests</h2><button class="btn primary" data-action="run-tests" ${state.tests === "running" ? "disabled" : ""}>${state.tests === "running" ? "Running…" : state.tests ? "Run again" : "Run tests"}</button></div>
    <p class="small muted">Each test generates synthetic spot images with known properties, runs the real analysis functions, and checks the result. Nothing is pre-filled. These tests check that the code behaves as designed; they do not show clinical accuracy.</p>
    ${Array.isArray(state.tests) ? `<p><b>${state.tests.filter(t => t.pass).length} of ${state.tests.length} passed</b> in ${state.tests.reduce((s, t) => s + t.ms, 0).toFixed(0)} ms.</p>
      <div class="table-wrap"><table><thead><tr><th>Result</th><th>Test</th><th>Measured</th><th class="num">ms</th></tr></thead><tbody>
      ${state.tests.map(t => `<tr><td class="${t.pass ? "test-pass" : "test-fail"}">${t.pass ? "PASS" : "FAIL"}</td><td>${esc(t.name)}</td><td class="small mono">${esc(t.detail)}</td><td class="num">${t.ms.toFixed(0)}</td></tr>`).join("")}</tbody></table></div>` : ""}
  </section>`;
}

/* ---------- Learn & care ---------- */
function mini(kind) {
  const shapes = {
    benign: `<circle cx="40" cy="40" r="20" fill="#7A4E33"/>`,
    A: `<path d="M22 44 Q20 22 40 20 Q52 20 56 30 Q64 48 50 58 Q34 66 22 44Z" fill="#6E4430"/>`,
    B: `<path d="M20 40 L26 26 L34 30 L40 18 L48 28 L58 24 L56 38 L62 46 L52 52 L50 62 L38 56 L28 60 L28 50Z" fill="#6E4430"/>`,
    C: `<circle cx="40" cy="40" r="21" fill="#8A5A3C"/><circle cx="46" cy="36" r="11" fill="#2E2220"/><circle cx="32" cy="46" r="7" fill="#B0493F"/><circle cx="44" cy="50" r="5" fill="#7C8798"/>`,
    D: `<circle cx="40" cy="40" r="30" fill="#7A4E33"/>`,
    E: `<circle cx="22" cy="40" r="10" fill="#7A4E33"/><path d="M34 40 h9" stroke="#55687A" stroke-width="2"/><path d="M43 36 l5 4 -5 4z" fill="#55687A"/><path d="M52 40 Q50 24 62 26 Q76 30 74 44 Q72 58 60 56 Q50 54 52 40Z" fill="#5A3828"/>`
  };
  return `<svg viewBox="0 0 80 80" width="76" height="76" aria-hidden="true"><rect width="80" height="80" rx="10" fill="var(--skin)"/>${shapes[kind]}</svg>`;
}
/* The printable calibration card: preview, how to use it, and a print sheet of 6 cards at actual size. */
function renderCardSection() {
  return `<section class="panel stack card-primary" id="card-section" aria-labelledby="card-h">
    <div class="row between"><h2 id="card-h">The Dermalytix calibration card</h2><span class="pill cat-none">Free · print at home</span></div>
    <div class="grid2" style="align-items:center">
      <div class="card-preview">${cardSVG({ px: 260 })}</div>
      <div class="stack">
        <p>Place the card over a spot so the spot shows through the window. The app finds the card in your photo and uses it to:</p>
        <ul class="reasons small">
          <li><b>Measure in millimetres</b> automatically, from the four corner markers.</li>
          <li><b>Correct the camera angle</b>, flattening the window into a straight-on view.</li>
          <li><b>Correct colours</b> using the six printed patches, so photos taken in different light match.</li>
        </ul>
        <ol class="steps small">
          <li>Print at <b>100% / “Actual size”</b> on plain matte paper (not glossy). Check that the line at the bottom measures 25 mm with a ruler.</li>
          <li>Cut around the card, then cut out the dashed window in the middle.</li>
          <li>Lay the card flat on the skin with the spot inside the window. Keep all four corners in the photo.</li>
          <li>Hold the phone parallel to the skin, about a hand’s width away, in bright indirect light. No flash.</li>
        </ol>
        <p class="small muted">Use one card per person, keep it clean, and don't use it on broken or irritated skin or on the face. The card helps on flat areas; on curved areas such as the shoulder, size is less accurate.</p>
        <div class="row">${STANDALONE ? `<button class="btn primary" data-action="print-card">Print 6 cards</button>` : `<span class="small muted">Printing is blocked in this embedded preview. Open the app directly in a browser to print the card sheet.</span>`}</div>
      </div>
    </div>
    <div class="card-print-sheet" aria-hidden="true">
      <p class="cps-title">Dermalytix calibration cards · print at 100% (Actual size) · each line below the window must measure 25 mm</p>
      <div class="cps-grid">${Array.from({ length: 6 }, () => `<div class="cps-cell">${cardSVG({ widthMm: 50 })}</div>`).join("")}</div>
      <p class="cps-note">Cut around each card and cut out the dashed window. Educational student prototype, not a medical device.</p>
    </div>
  </section>`;
}
function renderLearn() {
  const cards = [["A", "Asymmetry", "The two halves do not match."], ["B", "Border", "Edges are ragged, notched, blurred or uneven."], ["C", "Color", "More than one shade: tan, brown, black, sometimes red, white or blue-gray."], ["D", "Diameter", "Larger than 6 mm, about a pencil eraser. Melanomas can be smaller."], ["E", "Evolving", "Any change in size, shape, color or height, or new itching or bleeding."]];
  return `
  <section class="stack page-head"><span class="label eyebrow">Learn &amp; care</span><h1>The ABCDE warning signs, and where to get a spot checked</h1>
    <p class="lead">Dermatologists use ABCDE to decide which spots deserve a closer look. A sign on its own does not mean cancer, and a spot without any sign can still need attention.</p></section>
  ${renderCardSection()}
  <section class="grid3">
    ${cards.map(([k, t, what]) => `<div class="panel learn-card"><div class="compare-mini"><figure>${mini("benign")}<figcaption>Typical</figcaption></figure><figure>${mini(k)}<figcaption>${k === "E" ? "Changing" : "Warning sign"}</figcaption></figure></div><h3><span style="color:var(--accent)">${k}</span> · ${t}</h3><p class="small">${what}</p></div>`).join("")}
    <div class="panel learn-card"><h3>The "ugly duckling" sign</h3><p class="small">A spot that looks different from your other spots deserves attention even if it passes ABCDE. Dermalytix's experimental comparison looks for this among the spots you track.</p></div>
  </section>
  <section class="grid2">
    <div class="panel stack"><h3>Monthly self-check</h3><ol class="steps small">
      <li>In a bright room with a full-length mirror, check your face, ears, neck, chest and belly.</li>
      <li>Raise your arms. Check underarms, both sides of your arms, palms and between your fingers.</li>
      <li>Sit down. Check your legs, the soles of your feet, between your toes and under your nails.</li>
      <li>Use a hand mirror for your back, buttocks and scalp, or ask someone you trust to help.</li>
      <li>Photograph any spot you are unsure about and compare next month.</li></ol></div>
    <div class="panel stack"><h3>Skin of color</h3><p class="small">Melanoma is less common in Black, Hispanic and Asian people but is more often diagnosed late. Acral lentiginous melanoma appears on the palms, soles and under the nails, sometimes as a dark streak in a nail. Check these places every month.</p>
      <p class="small muted">Dermalytix's color groups and thresholds were set using lighter-skin images and have not been tested on darker skin.</p></div>
  </section>
  <div class="callout"><b>Get a spot checked soon if it</b> is growing or changing quickly, bleeds without injury, is a sore that won't heal, or looks very different from your other spots. Don't wait for an app.</div>
  <section class="grid3">
    <div class="panel stack-s"><h3>Find a dermatologist</h3><p class="small">The American Academy of Dermatology lists board-certified dermatologists by ZIP code.</p><a class="btn small" href="https://find-a-derm.aad.org/" target="_blank" rel="noopener">AAD Find a Dermatologist ↗</a></div>
    <div class="panel stack-s"><h3>Free skin cancer screenings</h3><p class="small">AAD volunteer dermatologists hold free screening events in the US.</p><a class="btn small" href="https://www.aad.org/public/public-health/skin-cancer-screenings" target="_blank" rel="noopener">Find a screening ↗</a></div>
    <div class="panel stack-s"><h3>Start with your own doctor</h3><p class="small">A primary care doctor or school nurse can look first and refer you. Bring the Dermalytix visit report.</p></div>
  </section>
  <section class="panel stack-s"><h3>Reliable information</h3><ul class="reasons small">
    <li><a href="https://www.aad.org/public/diseases/skin-cancer/find/at-risk/abcdes" target="_blank" rel="noopener">AAD: What to look for, the ABCDEs of melanoma</a></li>
    <li><a href="https://www.cancer.org/cancer/types/melanoma-skin-cancer.html" target="_blank" rel="noopener">American Cancer Society: Melanoma skin cancer</a></li>
    <li><a href="https://www.skincancer.org/skin-cancer-information/melanoma/" target="_blank" rel="noopener">Skin Cancer Foundation: Melanoma</a></li>
    <li><a href="https://www.cdc.gov/skin-cancer/prevention/index.html" target="_blank" rel="noopener">CDC: Preventing skin cancer</a></li></ul></section>`;
}

/* ---------- Privacy & data ---------- */
function storageBytes() { try { const s = localStorage.getItem(STORAGE_KEY); return s ? s.length * 2 : 0; } catch (e) { return null; } }
function renderPrivacy() {
  const bytes = storageBytes(), photos = state.lesions.reduce((s, l) => s + l.entries.length, 0);
  const ip = state.importPreview;
  return `
  <section class="stack page-head"><span class="label eyebrow">Privacy &amp; data</span><h1>Where your photos and answers go</h1>
    <p class="lead">Short answer: nowhere. Here is exactly how Dermalytix handles information.</p></section>
  <figure class="flow-graphic" style="margin:0"><svg viewBox="0 0 640 170" role="img" aria-label="Diagram: photos are analyzed and stored inside your browser on your device. Nothing is sent to a server.">
    <rect x="10" y="10" width="420" height="150" rx="14" fill="none" stroke="var(--accent)" stroke-width="2"/>
    <text x="26" y="34" font-size="13" font-weight="700" fill="var(--accent)" font-family="var(--f-display)">YOUR DEVICE · THIS BROWSER</text>
    <rect x="28" y="56" width="110" height="80" rx="10" fill="var(--sunk)" stroke="var(--line)"/><text x="83" y="92" text-anchor="middle" font-size="13" fill="var(--ink)" font-family="var(--f-body)">Camera or</text><text x="83" y="110" text-anchor="middle" font-size="13" fill="var(--ink)" font-family="var(--f-body)">photo file</text>
    <rect x="166" y="56" width="110" height="80" rx="10" fill="var(--sunk)" stroke="var(--line)"/><text x="221" y="92" text-anchor="middle" font-size="13" fill="var(--ink)" font-family="var(--f-body)">Analysis</text><text x="221" y="110" text-anchor="middle" font-size="12" fill="var(--muted)" font-family="var(--f-mono)">engine.js</text>
    <rect x="304" y="56" width="110" height="80" rx="10" fill="var(--sunk)" stroke="var(--line)"/><text x="359" y="92" text-anchor="middle" font-size="13" fill="var(--ink)" font-family="var(--f-body)">localStorage</text><text x="359" y="110" text-anchor="middle" font-size="12" fill="var(--muted)" font-family="var(--f-mono)">${STORAGE_KEY}</text>
    <path d="M140 96h22M278 96h22" stroke="var(--accent)" stroke-width="2.5"/><path d="M156 90l8 6-8 6zM294 90l8 6-8 6z" fill="var(--accent)"/>
    <path d="M436 96h70" stroke="var(--muted)" stroke-width="2" stroke-dasharray="5 5"/>
    <path d="M520 112h80a22 22 0 0 0 0-44 30 30 0 0 0-57-6 22 22 0 0 0-23 50z" fill="none" stroke="var(--muted)" stroke-width="2"/>
    <path d="M548 66l40 40M588 66l-40 40" stroke="var(--high)" stroke-width="3"/>
    <text x="566" y="140" text-anchor="middle" font-size="13" fill="var(--muted)" font-family="var(--f-body)">No server, no upload</text>
  </svg></figure>
  <section class="privacy-pillars" aria-label="How Dermalytix handles information">
    <div class="pillar"><div class="p-head"><span class="p-icon" aria-hidden="true">${ICONS.privacy}</span><div><span class="p-tag">DEVICE</span><h3>Photos never leave the device</h3></div></div><ul>
      <li>The app makes no network requests with your data. It uses only built-in system fonts and loads no outside scripts.</li>
      <li><b>Storage is browser localStorage.</b> Photos (as small JPEG images), scales, symptoms, notes and risk answers are saved under the key <code>${STORAGE_KEY}</code> for this website in this browser profile.</li>
      ${STANDALONE ? `<li><b>Offline support.</b> When installed as an app, a service worker caches the app's own files so it opens offline. It never caches or sends your photos.</li>` : ""}
    </ul></div>
    <div class="pillar"><div class="p-head"><span class="p-icon" aria-hidden="true">${ICONS.method}</span><div><span class="p-tag">ANALYSIS</span><h3>Analysis runs locally</h3></div></div><ul>
      <li>Every measurement is computed by JavaScript in this browser tab. There is no server, account or analytics.</li>
      <li><b>Measurements are not stored as facts.</b> They are recomputed from the photos every time the app opens.</li>
    </ul></div>
    <div class="pillar"><div class="p-head"><span class="p-icon" aria-hidden="true"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg></span><div><span class="p-tag">CONTROL</span><h3>You decide what is kept</h3></div></div><ul>
      <li>Export a backup of everything, below.</li>
      <li>Restore a backup; it is checked before anything changes.</li>
      <li>Delete all Dermalytix data on this device at any time.</li>
    </ul></div>
  </section>
  <section class="limits stack-s"><h3>What this does not protect against</h3><ul class="reasons small">
      <li>localStorage is <b>not encrypted</b> and is <b>not medical-grade storage</b>. Anyone who can use this browser profile can open the app and see the data.</li>
      <li>Clearing site data or browser history deletes the logbook. Export a backup if you want to keep it.</li>
      <li>Exported backup files contain your photos in plain form. Store them as carefully as the photos themselves.</li>
      <li>Dermalytix is not covered by health-privacy rules such as HIPAA, because no organization receives your data.</li>
    </ul></section>
  <section class="panel stack"><h3>Storage used</h3>
    <p class="small">${photos} photos across ${state.lesions.length} spots, about <b class="mono">${bytes == null ? "unknown" : (bytes / 1024).toFixed(0) + " KB"}</b>. Browsers typically allow about 5 MB per site (roughly 200 photos at this size).</p>
    ${bytes != null ? `<div class="meter" role="meter" aria-label="Storage used" aria-valuemin="0" aria-valuemax="5242880" aria-valuenow="${bytes}"><i style="width:${Math.min(100, bytes / 5242880 * 100).toFixed(1)}%"></i></div>` : ""}
  </section>
  <section class="grid2">
    <div class="panel stack"><h3>Export a backup</h3>
      <p class="small">A JSON file with the data version, spots, photos, dates, scales, symptoms, notes, risk answers, settings and the current measurements.</p>
      <div class="row">${STANDALONE ? `<button class="btn primary" data-action="export-download">Download backup (.json)</button>` : ""}<button class="btn" data-action="export-copy">${STANDALONE ? "Copy as text" : "Show backup text"}</button></div>
      ${!STANDALONE ? `<p class="hint">File downloads are blocked inside this embedded preview, so the backup is shown as text to copy into a file named <code>dermalytix-backup.json</code>. Opened directly in a browser, a download button appears.</p>` : ""}
      ${state.exportText != null ? `<label class="sr-only" for="export-text">Backup JSON</label><textarea id="export-text" readonly style="min-height:160px;font-family:var(--f-mono);font-size:.75rem">${esc(state.exportText)}</textarea><div class="row"><button class="btn small" data-action="export-select">Select all</button><span class="small muted">${(state.exportText.length / 1024).toFixed(0)} KB</span></div>` : ""}
    </div>
    <div class="panel stack"><h3>Restore from a backup</h3>
      <p class="small">The file is checked against the expected format before anything changes. Text is never run as code, unknown fields are dropped, and measurements are recomputed from the photos.</p>
      <label class="btn" style="align-self:flex-start">Choose backup file<input class="sr-only" type="file" id="import-file" accept="application/json,.json"></label>
      <div class="field"><label for="import-text">Or paste backup text</label><textarea id="import-text" style="min-height:90px;font-family:var(--f-mono);font-size:.75rem" placeholder='{"app":"dermalytix", …}'></textarea><button class="btn small" data-action="import-paste" style="align-self:flex-start">Check pasted backup</button></div>
      ${ip ? (ip.ok ? `<div class="banner"><span>Valid backup: <b>${ip.data.lesions.length} spots, ${ip.data.lesions.reduce((s, l) => s + l.entries.length, 0)} photos</b>. Restoring replaces everything currently stored.</span><span class="row"><button class="btn primary small" data-action="import-apply">Replace my logbook</button><button class="btn small" data-action="import-cancel">Cancel</button></span></div>`
        : `<div class="banner error"><span><b>Not imported.</b> ${ip.errors.map(esc).join(" ")}</span><button class="btn small" data-action="import-cancel">Dismiss</button></div>`) : ""}
    </div>
  </section>
  <section class="panel stack"><h3>Delete everything</h3>
    <p class="small">Removes every spot, photo, note, risk answer and setting from this browser. This cannot be undone unless you have a backup.</p>
    ${state.confirm === "delete-all" ? `<div class="confirm"><span><b>Delete all Dermalytix data on this device?</b></span><button class="btn danger" data-action="delete-all">Yes, delete everything</button><button class="btn" data-action="cancel-confirm">Cancel</button></div>` : `<button class="btn danger" data-action="ask" data-confirm="delete-all" style="align-self:flex-start">Delete all my Dermalytix data</button>`}
  </section>`;
}
function buildBackup() {
  return { app: "dermalytix", schemaVersion: SCHEMA_VERSION, engineVersion: ENGINE_VERSION, exportedAt: new Date().toISOString(),
    note: "Measurements are informational; Dermalytix recomputes them from the photos on import.",
    settings: state.settings, profile: state.profile,
    lesions: state.lesions.map(l => ({ ...sourceLesion(l), entries: l.entries.map(e => ({ ...sourceLesion({ ...l, entries: [e] }).entries[0], metrics: e.metrics, quality: e.quality ? { status: e.quality.status, score: e.quality.score } : null, comparison: e.comparison, category: e.assessment ? e.assessment.category : null })) })) };
}

/* ============================================================================
   Canvas drawing
   ============================================================================ */
function labelAt(ctx, text, x, y, color) {
  ctx.save(); ctx.font = "600 20px ui-monospace, Menlo, Consolas, monospace";
  const w = ctx.measureText(text).width + 12;
  const bx = Math.min(Math.max(4, x - w / 2), ctx.canvas.width - w - 4), by = Math.min(Math.max(4, y - 30), ctx.canvas.height - 30);
  ctx.fillStyle = "rgba(10,18,28,.78)"; ctx.fillRect(bx, by, w, 26);
  ctx.fillStyle = color; ctx.fillText(text, bx + 6, by + 19); ctx.restore();
}
function haloLine(ctx, pts, color, width, dash) {
  ctx.save(); ctx.lineJoin = "round"; ctx.lineCap = "round";
  for (const [c, w] of [["rgba(0,0,0,.55)", width + 2.5], [color, width]]) {
    ctx.strokeStyle = c; ctx.lineWidth = w; ctx.setLineDash(dash || []); ctx.beginPath();
    pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.stroke();
  }
  ctx.restore();
}
function pixelLayer(W, fn) {
  const img = new ImageData(W, W);
  for (let i = 0; i < W * W; i++) { const c = fn(i); if (c) { img.data[i * 4] = c[0]; img.data[i * 4 + 1] = c[1]; img.data[i * 4 + 2] = c[2]; img.data[i * 4 + 3] = c[3]; } }
  const cv = newCanvas(W); cv.getContext("2d").putImageData(img, 0, 0); return cv;
}
function drawOverlays(ctx, a, entry, ov) {
  const S = ctx.canvas.width / WORK, m = a.metrics;
  ctx.imageSmoothingEnabled = false;
  if (ov.mask) ctx.drawImage(pixelLayer(WORK, i => a.mask[i] ? [40, 120, 255, 115] : null), 0, 0, ctx.canvas.width, ctx.canvas.height);
  if (ov.colors) ctx.drawImage(pixelLayer(WORK, i => a.groupMap[i] !== 255 ? [...COLOR_GROUPS[a.groupMap[i]].rgb, 235] : null), 0, 0, ctx.canvas.width, ctx.canvas.height);
  if (ov.asym) ctx.drawImage(pixelLayer(WORK, i => a.asymMap[i] & 1 ? [255, 110, 40, 180] : null), 0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.imageSmoothingEnabled = true;
  const P = ([x, y]) => [(x + 0.5) * S, (y + 0.5) * S];
  const axis = (len, ang) => { const dx = Math.cos(ang) * len / 2, dy = Math.sin(ang) * len / 2; return [P([m.cx - dx, m.cy - dy]), P([m.cx + dx, m.cy + dy])]; };
  if (ov.asym) { haloLine(ctx, axis(m.majorLenPx * 1.25, m.theta), "#FF8A3D", 2, [10, 7]); labelAt(ctx, `fold: ${(m.asymMajor * 100).toFixed(0)}% miss`, P([m.cx, m.cy])[0], P([m.cx, m.cy - m.minorLenPx / 2])[1] - 8, "#FFB37A"); }
  if (ov.contour && a.contour) haloLine(ctx, [...a.contour, a.contour[0]].map(P), "#38BDF8", 2.2);
  if (ov.axes) { haloLine(ctx, axis(m.majorLenPx, m.theta), "#FBBF24", 2.2); haloLine(ctx, axis(m.minorLenPx, m.theta + Math.PI / 2), "#FBBF24", 2.2, [6, 5]); }
  if (ov.feret) {
    const a1 = P(m.feretA), b1 = P(m.feretB);
    haloLine(ctx, [a1, b1], "#F472B6", 2.4);
    labelAt(ctx, m.diameterMm ? `${m.diameterMm.toFixed(1)} mm` : `${m.feretPx.toFixed(0)} px`, (a1[0] + b1[0]) / 2, Math.max(a1[1], b1[1]) + 40, "#F9A8D4");
  }
  if (ov.center) { const [x, y] = P([m.cx, m.cy]); haloLine(ctx, [[x - 10, y], [x + 10, y]], "#FFFFFF", 2); haloLine(ctx, [[x, y - 10], [x, y + 10]], "#FFFFFF", 2); }
  if (ov.scale && entry.scale && entry.scale.line) {
    const l = entry.scale.line; haloLine(ctx, [[l.x1 * S, l.y1 * S], [l.x2 * S, l.y2 * S]], "#FDE047", 3);
    labelAt(ctx, `${entry.scale.knownMm} mm`, (l.x1 + l.x2) / 2 * S, Math.min(l.y1, l.y2) * S, "#FDE047");
  }
}
async function drawAnalysisCanvas() {
  const cv = $("#analysis-canvas"); if (!cv) return;
  const l = currentLesion(); if (!l) return;
  const e = currentEntry(l), a = await getAnalysis(e), ctx = cv.getContext("2d");
  ctx.clearRect(0, 0, cv.width, cv.height);
  if (state.overlays.base === "corrected") ctx.drawImage(rgbaToCanvas(a.corrected, WORK), 0, 0, cv.width, cv.height);
  else ctx.drawImage(await loadImage(e.img), 0, 0, cv.width, cv.height);
  if (a.ok && a.metrics) drawOverlays(ctx, a, e, state.overlays);
}
function drawIntakeCanvas() {
  const it = state.intake, cv = $("#intake-canvas"); if (!it || !cv || !it.cropCanvas) return;
  const ctx = cv.getContext("2d"), S = cv.width / WORK;
  ctx.clearRect(0, 0, cv.width, cv.height); ctx.drawImage(it.cropCanvas, 0, 0, cv.width, cv.height);
  if (it.analysis && it.analysis.contour) haloLine(ctx, [...it.analysis.contour, it.analysis.contour[0]].map(([x, y]) => [(x + .5) * S, (y + .5) * S]), "#38BDF8", 2.2);
  if (it.line) {
    haloLine(ctx, [[it.line.x1 * S, it.line.y1 * S], [it.line.x2 * S, it.line.y2 * S]], "#FDE047", 3);
    for (const [x, y] of [[it.line.x1, it.line.y1], [it.line.x2, it.line.y2]]) { ctx.beginPath(); ctx.arc(x * S, y * S, 6, 0, 7); ctx.fillStyle = "#FDE047"; ctx.fill(); }
    labelAt(ctx, `${lineLen(it.line).toFixed(0)} px`, (it.line.x1 + it.line.x2) / 2 * S, Math.min(it.line.y1, it.line.y2) * S, "#FDE047");
  }
  drawCardCanvas();
}
// The full photo with what the card detector found: markers (pink), card edge (blue), window (yellow).
function drawCardCanvas() {
  const it = state.intake, cv = $("#intake-card-canvas");
  if (!it || !cv || !it.rotated || !it.card || !it.card.detection || !it.card.detection.found) return;
  const src = it.rotated, d = it.card.detection;
  cv.height = Math.round(cv.width * src.height / src.width);
  const ctx = cv.getContext("2d"), k = cv.width / src.width;
  ctx.drawImage(src, 0, 0, cv.width, cv.height);
  const poly = (pts, color, w, dash) => haloLine(ctx, [...pts, pts[0]].map(([x, y]) => [x * k, y * k]), color, w, dash);
  for (const q of d.markerQuads) poly(q, "#F472B6", 2.2);
  poly(d.corners, "#38BDF8", 2);
  poly(d.windowCorners, "#FDE047", 2, [6, 4]);
}
function edgeOf(mask, G, i) { const x = i % G, y = (i / G) | 0; return mask[i] && (x === 0 || y === 0 || x === G - 1 || y === G - 1 || !mask[i - 1] || !mask[i + 1] || !mask[i - G] || !mask[i + G]); }
async function drawCompare() {
  const body = $("#compare-body"); if (!body) return;
  const l = currentLesion(), e = currentEntry(l), rel = reliableEntries(l);
  const idx = rel.indexOf(e); if (idx < 1) return;
  const older = state.compareMode === "first" ? rel[0] : rel[idx - 1];
  try {
    const c = await getComparison(older, e);
    body.innerHTML = compareBodyHTML(older, e, c);
    const { G, prevRgb, curRgb, prevMask, curMask } = c.canonical;
    const paint = (id, rgb, mask, color) => {
      const cv = $(id); if (!cv) return; const img = new ImageData(new Uint8ClampedArray(rgb), G, G);
      for (let i = 0; i < G * G; i++) if (edgeOf(mask, G, i)) { img.data[i * 4] = color[0]; img.data[i * 4 + 1] = color[1]; img.data[i * 4 + 2] = color[2]; }
      cv.getContext("2d").putImageData(img, 0, 0);
    };
    paint("#cmp-old", prevRgb, prevMask, [59, 130, 246]);
    paint("#cmp-new", curRgb, curMask, [240, 138, 36]);
    const d = $("#cmp-diff"); if (d) {
      const img = new ImageData(G, G);
      for (let i = 0; i < G * G; i++) {
        const g = (prevRgb[i * 4] * .3 + prevRgb[i * 4 + 1] * .59 + prevRgb[i * 4 + 2] * .11) * 0.55 + 60;
        let c3 = [g, g, g];
        if (prevMask[i] && curMask[i]) c3 = [g * 0.55, g * 0.55, g * 0.55];
        else if (curMask[i]) c3 = [240, 138, 36]; else if (prevMask[i]) c3 = [59, 130, 246];
        img.data[i * 4] = c3[0]; img.data[i * 4 + 1] = c3[1]; img.data[i * 4 + 2] = c3[2]; img.data[i * 4 + 3] = 255;
      }
      d.getContext("2d").putImageData(img, 0, 0);
    }
  } catch (err) { body.innerHTML = `<p class="q-fail">Comparison failed: ${esc(err.message)}</p>`; }
}
async function drawMethodStages() {
  const cv = $("#st-photo"); if (!cv) return;
  const withPhotos = state.lesions.filter(l => reliableEntries(l).length);
  const sel = withPhotos.find(l => l.id === state.methodLesionId) || withPhotos[0];
  const e = reliableEntries(sel).slice(-1)[0], a = await getAnalysis(e);
  cv.getContext("2d").drawImage(await loadImage(e.img), 0, 0, 256, 256);
  $("#st-corrected").getContext("2d").drawImage(rgbaToCanvas(a.corrected, WORK), 0, 0);
  $("#st-mask").getContext("2d").drawImage(pixelLayer(WORK, i => a.mask[i] ? [20, 28, 40, 255] : [235, 240, 244, 255]), 0, 0);
  const c = $("#st-contour").getContext("2d");
  c.drawImage(await loadImage(e.img), 0, 0, 256, 256);
  drawOverlays(c, a, e, { contour: true, center: true, axes: true, feret: true });
}

/* ============================================================================
   After-render wiring (per-view listeners and async canvas work)
   ============================================================================ */
function afterRender() {
  if (state.tab === "map" && !state.lesionId) {
    const svg = $("#bodysvg");
    svg && svg.addEventListener("click", ev => {
      const dot = ev.target.closest(".dot"); if (dot) { openLesion(dot.dataset.lesion); return; }
      const pt = svg.createSVGPoint(); pt.x = ev.clientX; pt.y = ev.clientY;
      const p = pt.matrixTransform(svg.getScreenCTM().inverse());
      if (!inBody(p.x, p.y)) return;
      startNewSpot(state.view, Math.round(p.x), Math.round(p.y));
    });
  }
  if (state.intake) wireIntake();
  if (state.tab === "map" && state.lesionId) { drawAnalysisCanvas().catch(err => toast("Drawing failed: " + err.message)); drawCompare(); }
  if (state.tab === "method") drawMethodStages().catch(() => {});
  if (state.tab === "overview") drawHomePreview().catch(() => {});
}
function startNewSpot(view, x, y) {
  const cur = state.intake;
  if (cur && cur.mode === "new" && cur.img) { readIntakeInputs(); cur.pending = { view, x, y }; rerenderKeepScroll(); toast("Location moved to " + regionAt(view, x, y)); return; }
  state.mapPrompt = false;
  state.intake = newIntake("new", { pending: { view, x, y }, name: regionAt(view, x, y) });
  rerenderKeepScroll();
  const panel = $("#intake"); if (panel) { panel.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" }); const n = $("#in-name"); n && n.focus({ preventScroll: true }); }
}
function wireIntake() {
  const it = state.intake;
  for (const id of ["#in-camera", "#in-file"]) { const inp = $(id); inp && inp.addEventListener("change", () => takeIntakeFile(inp.files[0])); }
  for (const id of ["#pick-camera", "#pick-file"]) {
    const el = $(id); if (!el) continue;
    el.addEventListener("dragover", ev => { ev.preventDefault(); el.classList.add("over"); });
    el.addEventListener("dragleave", () => el.classList.remove("over"));
    el.addEventListener("drop", ev => { ev.preventDefault(); el.classList.remove("over"); takeIntakeFile(ev.dataTransfer.files[0]); });
  }
  const zoom = $("#in-zoom");
  zoom && zoom.addEventListener("input", () => { it.zoom = parseFloat(zoom.value); $("#zoom-val").textContent = it.zoom.toFixed(1) + "×"; cropChanged(it); scheduleIntakeAnalysis(); });
  const ref = $("#in-ref");
  ref && ref.addEventListener("change", () => { it.refPreset = ref.value; const p = REF_PRESETS.find(r => r[0] === ref.value); if (p && p[2]) { it.knownMm = p[2]; $("#in-known").value = p[2]; } scheduleIntakeAnalysis(false); });
  for (const id of ["#in-known", "#in-field"]) { const el = $(id); el && el.addEventListener("input", () => { readIntakeInputs(); scheduleIntakeAnalysis(false); }); }
  const panel = $("#intake");
  panel && panel.addEventListener("change", ev => {
    if (ev.target.id === "in-colorcorrect") { readIntakeInputs(); it.colorCorrect = ev.target.checked; reprocessCard(it); rerenderKeepScroll(); scheduleIntakeAnalysis(true); return; }
    if (ev.target.matches("[data-sy], #in-anyway, #in-name, #in-date")) { readIntakeInputs(); if (ev.target.id === "in-anyway") updateIntakeDynamic(); }
  });
  const cv = $("#intake-canvas");
  if (cv) {
    const toWork = ev => { const r = cv.getBoundingClientRect(); return [Math.min(WORK, Math.max(0, (ev.clientX - r.left) / r.width * WORK)), Math.min(WORK, Math.max(0, (ev.clientY - r.top) / r.height * WORK))]; };
    let drawing = false;
    cv.addEventListener("pointerdown", ev => {
      if (it.scaleMethod === "card" && it.card && it.card.ok) return;   // framing comes from the card
      const [x, y] = toWork(ev);
      if (it.tool === "line") { drawing = true; it.line = { x1: x, y1: y, x2: x, y2: y }; it.message = ""; cv.setPointerCapture(ev.pointerId); drawIntakeCanvas(); }
      else {
        // Re-center: move the crop so the tapped point becomes the middle.
        const w = it.rotated.width, h = it.rotated.height;
        it.center = { x: (it.crop.sx + x / WORK * it.crop.side) / w, y: (it.crop.sy + y / WORK * it.crop.side) / h };
        cropChanged(it); scheduleIntakeAnalysis();
      }
    });
    cv.addEventListener("pointermove", ev => { if (!drawing) return; const [x, y] = toWork(ev); it.line.x2 = x; it.line.y2 = y; drawIntakeCanvas(); });
    const end = () => { if (!drawing) return; drawing = false; if (lineLen(it.line) < 8) { it.line = null; it.message = "That line was too short. Drag across the whole reference."; } scheduleIntakeAnalysis(false); };
    cv.addEventListener("pointerup", end); cv.addEventListener("pointercancel", end);
  }
  if (it.img) { if (it.cropCanvas) updateIntakeDynamic(); else scheduleIntakeAnalysis(); }
}

/* ============================================================================
   Events
   ============================================================================ */
function toast(msg) { const t = $("#toast"); t.textContent = msg; t.hidden = false; clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.hidden = true; }, 3200); }
async function copyText(text, fallbackTarget) {
  try { await navigator.clipboard.writeText(text); toast("Copied"); return true; }
  catch (e) {
    let ta = $("#copy-fallback");
    if (!ta) { ta = document.createElement("textarea"); ta.id = "copy-fallback"; ta.style.cssText = "width:100%;min-height:200px;margin-top:10px;font-family:var(--f-mono);font-size:.78rem"; fallbackTarget.after(ta); }
    ta.value = text; ta.focus(); ta.select(); toast("Copying is blocked here. The text is selected below; copy it with your keyboard or menu.");
    return false;
  }
}
async function handleAction(a, t) {
  const l = currentLesion();
  switch (a) {
    case "clear-examples":
      state.lesions = state.lesions.filter(x => !x.example); if (state.profile.example) state.profile = {}; state.examples = false; state.lesionId = null; state.intake = null;
      persist(); toast("Examples cleared"); render(); break;
    case "add-by-region": { const [n, x, y] = REGION_PRESETS[state.view][+$("#region-select").value]; startNewSpot(state.view, x, y); state.intake.name = n; const ni = $("#in-name"); if (ni) ni.value = n; break; }
    case "track-new": state.mapPrompt = true; setTab("map"); { const r = $("#region-select"); r && r.focus({ preventScroll: true }); } break;
    case "continue": {
      const nx = homeStats().next;
      if (!nx) { state.mapPrompt = true; setTab("map"); break; }
      openLesion(nx.l.id); state.intake = newIntake("checkin", { lesionId: nx.l.id }); rerenderKeepScroll();
      const p = $("#intake"); p && p.scrollIntoView({ block: "start" }); break;
    }
    case "cancel-intake": state.intake = null; rerenderKeepScroll(); break;
    case "start-checkin": state.intake = newIntake("checkin", { lesionId: l.id }); rerenderKeepScroll(); { const p = $("#intake"); p && p.scrollIntoView({ block: "start" }); } break;
    case "intake-tool": readIntakeInputs(); state.intake.tool = t.dataset.tool; rerenderKeepScroll(); break;
    case "intake-scale": readIntakeInputs(); if (t.dataset.method === "card" && !(state.intake.card && state.intake.card.ok)) break; state.intake.scaleMethod = t.dataset.method; if (t.dataset.method !== "reference") { state.intake.tool = "center"; } else state.intake.tool = "line"; state.intake.message = ""; rerenderKeepScroll(); scheduleIntakeAnalysis(true); break;
    case "intake-rotate": { const it = state.intake; it.rotation = (it.rotation + 90) % 360; it.rotated = makeRotated(it.img, it.rotation); it.center = { x: 0.5, y: 0.5 }; cropChanged(it); runCardDetection(it); rerenderKeepScroll(); scheduleIntakeAnalysis(); break; }
    case "intake-replace": readIntakeInputs(); Object.assign(state.intake, { img: null, rotated: null, cropCanvas: null, rgba: null, analysis: null, line: null, card: null, cardSource: null, scaleMethod: "none" }); rerenderKeepScroll(); break;
    case "intake-save": await saveIntake(); break;
    case "back-map": state.lesionId = null; state.intake = null; render(); break;
    case "base": state.overlays.base = t.dataset.base; $$('[data-action="base"]').forEach(b => b.setAttribute("aria-pressed", b.dataset.base === state.overlays.base)); drawAnalysisCanvas(); break;
    case "compare-mode": state.compareMode = t.dataset.mode; $$('[data-action="compare-mode"]').forEach(b => b.setAttribute("aria-pressed", b.dataset.mode === state.compareMode)); drawCompare(); break;
    case "ask": state.confirm = t.dataset.confirm; rerenderKeepScroll(); break;
    case "cancel-confirm": state.confirm = null; rerenderKeepScroll(); break;
    case "delete-lesion": state.lesions = state.lesions.filter(x => x !== l); state.lesionId = null; state.confirm = null; persist(); toast(`${l.code} deleted`); render(); break;
    case "delete-entry": { const e = currentEntry(l); l.entries = l.entries.filter(x => x !== e); state.entryId = null; state.confirm = null; await processLesion(l); persist(); toast("Photo deleted"); rerenderKeepScroll(); break; }
    case "save-notes": l.notes = $("#lesion-notes").value.slice(0, 2000); toast(persist() ? "Notes saved" : "Notes NOT saved: storage problem"); break;
    case "rename": { const v = $("#lesion-name").value.trim().slice(0, 80); if (!v) { toast("Enter a name first."); break; } l.name = v; persist(); toast("Renamed"); rerenderKeepScroll(); break; }
    case "reset-profile": state.profile = {}; persist(); render(); break;
    case "print": window.print(); break;
    case "print-card": document.body.dataset.print = "card"; window.print(); break;
    case "copy-report": await copyText(reportText(), t.closest(".row")); break;
    case "run-tests":
      state.tests = "running"; rerenderKeepScroll(); await sleep0(); await new Promise(r => setTimeout(r, 30));
      state.tests = runValidationTests(); rerenderKeepScroll(); break;
    case "export-download": {
      const blob = new Blob([JSON.stringify(buildBackup(), null, 1)], { type: "application/json" });
      const url = URL.createObjectURL(blob), aEl = document.createElement("a");
      aEl.href = url; aEl.download = `dermalytix-backup-${new Date().toISOString().slice(0, 10)}.json`; document.body.appendChild(aEl); aEl.click(); aEl.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000); toast("Backup download started"); break;
    }
    case "export-copy": state.exportText = JSON.stringify(buildBackup()); rerenderKeepScroll(); { const ta = $("#export-text"); if (ta) { ta.focus(); ta.select(); } } if (STANDALONE) await copyText(state.exportText, $("#export-text")); break;
    case "export-select": { const ta = $("#export-text"); ta.focus(); ta.select(); break; }
    case "import-paste": checkImport($("#import-text").value); break;
    case "import-cancel": state.importPreview = null; rerenderKeepScroll(); break;
    case "import-apply": await applyImport(); break;
    case "delete-all":
      try { localStorage.removeItem(STORAGE_KEY); localStorage.removeItem(LEGACY_KEY); } catch (e) { /* storage blocked: nothing stored */ }
      Object.assign(state, { lesions: [], profile: {}, settings: { doctorNotes: "" }, examples: false, confirm: null, lesionId: null, intake: null, exportText: null, importPreview: null, tests: null });
      runtime.analyses.clear(); runtime.comparisons.clear();
      toast("All Dermalytix data on this device was deleted"); render(); break;
  }
}
function checkImport(text) {
  if (!text || !text.trim()) { toast("Paste the backup text first."); return; }
  if (text.length > 60e6) { state.importPreview = { ok: false, errors: ["The backup is larger than 60 MB."] }; rerenderKeepScroll(); return; }
  let obj; try { obj = JSON.parse(text); } catch (e) { state.importPreview = { ok: false, errors: ["The text is not valid JSON: " + e.message] }; rerenderKeepScroll(); return; }
  state.importPreview = validateBackup(obj); rerenderKeepScroll();
}
async function applyImport() {
  const ip = state.importPreview; if (!ip || !ip.ok) return;
  state.lesions = ip.data.lesions; state.profile = ip.data.profile; state.settings = ip.data.settings; state.examples = state.lesions.some(l => l.example);
  state.importPreview = null; state.exportText = null; runtime.analyses.clear(); runtime.comparisons.clear(); assignCodes();
  state.loading = true; render();
  try { await processAll(); } catch (e) { toast("Some photos could not be measured: " + e.message); }
  state.loading = false; persist(); render(); toast(`Restored ${state.lesions.length} spots`);
}

document.addEventListener("click", async ev => {
  const t = ev.target.closest("[data-tab],[data-goto],[data-lesion],[data-view],[data-entry],[data-action]");
  if (!t || t.closest("#bodysvg")) return;
  if (t.disabled) return;
  if (t.dataset.tab) { setTab(t.dataset.tab); return; }
  if (t.dataset.goto) { ev.preventDefault(); setTab(t.dataset.goto); return; }
  if (t.dataset.lesion) { ev.preventDefault(); openLesion(t.dataset.lesion); return; }
  if (t.dataset.view) { state.view = t.dataset.view; if (state.intake && state.intake.mode === "new" && !state.intake.img) state.intake = null; render(); return; }
  if (t.dataset.entry) { state.entryId = t.dataset.entry; state.confirm = null; rerenderKeepScroll(); return; }
  if (t.dataset.action) { try { await handleAction(t.dataset.action, t); } catch (e) { toast("Something went wrong: " + e.message); console.error(e); } }
});
document.addEventListener("change", ev => {
  const t = ev.target;
  if (t.dataset && t.dataset.overlay) { state.overlays[t.dataset.overlay] = t.checked; if (t.dataset.overlay === "colors") rerenderKeepScroll(); else drawAnalysisCanvas(); return; }
  if (t.id === "trend-metric") { state.trendMetric = t.value; rerenderKeepScroll(); return; }
  if (t.id === "method-lesion") { state.methodLesionId = t.value; rerenderKeepScroll(); return; }
  if (t.id === "doctor-notes") { state.settings.doctorNotes = t.value.slice(0, 4000); persist(); toast("Notes saved"); return; }
  if (t.id === "import-file") {
    const f = t.files[0]; if (!f) return;
    if (f.size > 60e6) { state.importPreview = { ok: false, errors: ["The file is larger than 60 MB."] }; rerenderKeepScroll(); return; }
    const r = new FileReader(); r.onload = () => checkImport(String(r.result)); r.onerror = () => toast("The file could not be read."); r.readAsText(f); return;
  }
  if (t.closest && t.closest("#profile-form") && t.name) {
    state.profile[t.name] = t.value; delete state.profile.example; persist();
    $("#profile-result").innerHTML = profileResultHTML(); // update only the result, keeping keyboard focus on the answer
  }
});
window.addEventListener("afterprint", () => { delete document.body.dataset.print; });
window.addEventListener("hashchange", () => { const h = location.hash.slice(1); if (TABS.includes(h) && h !== state.tab) setTab(h); });

/* ============================================================================
   Start-up
   ============================================================================ */
(async function init() {
  const h = (location.hash || "").slice(1);
  if (TABS.includes(h)) state.tab = h;
  render();
  try {
    const seeded = !loadStored();
    if (seeded) await seedExamples();
    await processAll();
    if (seeded) persist();
  } catch (e) {
    state.storageError = "Start-up problem: " + e.message;
  }
  state.loading = false;
  render();
  // Offline/installable app support, only when opened directly over HTTPS (not inside an embedded preview).
  if (STANDALONE && "serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    const link = document.createElement("link"); link.rel = "manifest"; link.href = "manifest.json"; document.head.appendChild(link);
    navigator.serviceWorker.register("sw.js").catch(err => console.warn("Service worker not registered:", err.message));
  }
})();
