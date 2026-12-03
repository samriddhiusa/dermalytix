# Dermalytix — skin-spot logbook (Congressional App Challenge 2026)

Dermalytix helps a person systematically photograph skin spots over time, measure their visible ABCDE features, detect change between photos, and bring an organized report to a healthcare professional.

**It is an educational student prototype. It cannot determine whether a spot is cancerous. Only a qualified healthcare professional can diagnose melanoma.**

## Files

| File | Purpose |
|---|---|
| `index.html` | The complete app (built file: template + engine + UI inlined). Open it in any modern browser. |
| `src/engine.js` | Pure analysis engine: image processing, measurements, comparison, tests. No DOM. Runs in Node too. |
| `src/app.js` | User interface: state, storage, rendering, events, canvas overlays. |
| `src/template.html` | HTML shell and CSS (including print styles). |
| `src/build.py` | Inlines `engine.js` and `app.js` into `index.html`. Run `python3 src/build.py` after editing. |
| `manifest.json`, `sw.js`, `icon-192.png`, `icon-512.png` | Installable/offline web-app support. |

## Running

- Simplest: open `index.html` in Chrome, Edge, Safari or Firefox.
- Installable + offline: host the folder over HTTPS (for example GitHub Pages: push the folder, enable Pages). The service worker registers only over HTTPS or `localhost`.
- Run the algorithm tests from a terminal: `node -e "require('./src/engine.js').runValidationTests().forEach(t=>console.log(t.pass?'PASS':'FAIL',t.name,'|',t.detail))"`

## Architecture

```
photo → crop/zoom/rotate (app.js, intake)
      → analyzeImage()           quality checks, lighting correction, segmentation,
                                 contour, ABCD measurements          (engine.js)
      → compareAnalyses()        color matching, alignment, change metrics
      → assessPhoto()            category + plain-language reasons
      → UI: analysis overlays, evolution view, report, body map
```

Stored data (localStorage key `dermalytix.v2`) holds only source data: photos (256×256 JPEG), dates, scale calibration, symptoms, notes, risk answers. Every measurement is recomputed from the photos when the app opens, so results are reproducible and imported numbers are never trusted.

## Major algorithms (all in `src/engine.js`)

| Algorithm | Function |
|---|---|
| sRGB → CIELAB, ΔE color distance | `rgbToLab`, `deltaE` |
| Least-squares plane fit for uneven lighting | `fitIlluminationPlane`, `correctIllumination` |
| Otsu threshold | `otsuThreshold` |
| Stack-based connected components, hole filling | `selectCentralComponent`, `fillHoles` |
| Moore-neighbor contour tracing | `traceContour` |
| Monotone-chain convex hull, max Feret diameter | `convexHull`, `maxFeret` |
| Image moments, principal axes | `shapeMoments` |
| Mirror-fold asymmetry | `mirrorAsymmetry` |
| Isoperimetric border ratio | `analyzeImage` |
| Sobel edge sharpness (blur check) | `edgeSharpness` |
| Line calibration (mm per pixel) | `calibrateFromLine` |
| Photometric normalization + principal-axis registration with IoU search | `compareAnalyses` |
| Hellinger distance between color distributions | `compareAnalyses` |
| Leave-one-out robust z-scores ("ugly duckling") | `uglyDuckling` |
| Whitelist schema validation for imports | `validateBackup` |
| Deterministic synthetic lesion generator + 16 tests | `makeSyntheticLesion`, `VALIDATION_TESTS` |

## Limitations

- Thresholds and weights were chosen by hand; nothing is clinically validated.
- Segmentation assumes one spot darker than the surrounding skin. Hair, tattoos or nearby spots can confuse it.
- Color groups were tuned on lighter skin and have not been tested on darker skin.
- Alignment corrects position, rotation and (with calibration) scale, not camera tilt or perspective.
- Data is stored unencrypted in the browser.
