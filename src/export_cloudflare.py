# Build the Cloudflare Pages export: a normal HTML document (doctype, head, charset, viewport)
# plus manifest, service worker, icons and README, zipped with index.html at the ZIP root.
import json, pathlib, re, shutil, sys, zipfile
root = pathlib.Path(__file__).resolve().parent.parent
out = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else root / "deploy"
out.mkdir(parents=True, exist_ok=True)
body = (root / "index.html").read_text(encoding="utf-8")
body = body.replace('<meta name="claude:viewport-fit-sides" content="cover">\n', "", 1)
i = body.index("<style>"); j = body.index("</style>", i) + len("</style>")
head_bits, style, page = body[:i], body[i:j], body[j:]
reset = """<style>
/* Base reset matching the original preview environment, so the static site renders identically. */
:root{color-scheme:light;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}
body{margin:0;font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
img{max-width:100%}
[hidden]{display:none!important}
</style>
"""
doc = ('<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n'
       '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n'
       + head_bits + '<link rel="icon" type="image/png" sizes="192x192" href="./icon-192.png">\n'
       '<link rel="apple-touch-icon" href="./icon-192.png">\n' + reset + style + '\n</head>\n<body>\n' + page.strip() + '\n</body>\n</html>\n')
assert "claude" not in doc.lower(), "Claude-specific reference left in export"
(out / "index.html").write_text(doc, encoding="utf-8")
m = json.loads((root / "manifest.json").read_text())
m.update(start_url="./", scope="./", id="./")
m["icons"] = [{"src": "./icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
              {"src": "./icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any"}]
(out / "manifest.json").write_text(json.dumps(m, indent=2) + "\n")
(out / "sw.js").write_text("""/* Dermalytix service worker: caches the app's own files so it opens offline.
   It never caches or transmits user photos; those live only in the page's localStorage.
   Precache "./" (not "./index.html"): Cloudflare Pages redirects /index.html to /, and a cached
   redirect can blank a page load. */
const CACHE = "dermalytix-v4";
const APP_FILES = ["./", "./manifest.json", "./icon-192.png", "./icon-512.png"];
self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(APP_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// Network first (so updates arrive), falling back to the cache when offline. Never cache redirects.
self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  const isPage = req.mode === "navigate";
  event.respondWith(
    fetch(req).then(res => {
      if (res.ok && !res.redirected && res.type === "basic") { const copy = res.clone(); caches.open(CACHE).then(c => c.put(isPage ? "./" : req, copy)); }
      return res;
    }).catch(() => caches.match(isPage ? "./" : req).then(hit => hit || (isPage ? caches.match("./") : Response.error())))
  );
});
""")
for f in ["icon-192.png", "icon-512.png"]: shutil.copy(root / f, out / f)
(out / "README.md").write_text("""# Dermalytix (static site)

Dermalytix is a skin-spot logbook: it photographs, measures and tracks skin spots over time and prepares a report to show a healthcare professional.
It is an educational student prototype. It cannot determine whether a spot is cancerous. Only a qualified healthcare professional can diagnose melanoma.

## Files

| File | Purpose |
|---|---|
| `index.html` | The complete app: HTML, CSS and JavaScript in one file. No build step, no libraries, no network requests. |
| `manifest.json` | Web-app manifest (install to home screen). |
| `sw.js` | Service worker: caches the app's own files for offline use. Never caches or sends photos. |
| `icon-192.png`, `icon-512.png` | App icons. |

## Calibration card

The app's Learn & care page shows the printable Dermalytix calibration card and can print a sheet of six at actual size.
Place the card over a spot; the app finds its four corner markers and corrects scale, camera angle and colour automatically.

## Deploy to Cloudflare Pages (Direct Upload)

1. Cloudflare dashboard > Workers & Pages > Create > Pages > Upload assets.
2. Upload this ZIP. `index.html` must be at the top level.
3. No build command, no framework preset, no environment variables.

## Data

All photos, answers and notes are stored in the browser's localStorage under the key `dermalytix.v2` on the device that uses the site. Nothing is uploaded.
""")
files = ["index.html", "manifest.json", "sw.js", "icon-192.png", "icon-512.png", "README.md"]
zp = root.parent / "Dermalytix-Cloudflare.zip"
with zipfile.ZipFile(zp, "w", zipfile.ZIP_DEFLATED) as z:
    for f in files: z.write(out / f, f)
print(zp, [n for n in zipfile.ZipFile(zp).namelist()])
