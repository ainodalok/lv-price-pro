# Building LV Price Pro from Source (Mozilla AMO Review)

## Requirements

- **Python 3.10+** (standard library only)
- **Zero external dependencies**: no `npm`, no `node`, no `pip` packages
- **Zero network calls** during the build

## Reproducible Build Command

From the root of the unpacked source archive, run:

```bash
python3 build.py
```

## Build Output

- Signed submission target: `dist/lv-price-pro-firefox.xpi` (unpacked files in `dist/firefox/`)
- `build.py` bundles the ES modules under `src/` into readable, unminified IIFE bundles (`boot.js`, `content.js`, `background.js`, `popup/popup.js`, `popup/permissions.js`), writes `popup/popup.html` and `popup/permissions.html` with injected version metadata, inlines `src/ui/styles.css`, generates PNG icons via stdlib `zlib`/`struct`, and packages the XPI with deterministic LF (`\n`) line endings and fixed ZIP timestamps (`2026-01-01 00:00:00`).
- Running `python3 build.py` on Linux, macOS, or Windows reproduces `dist/lv-price-pro-firefox.xpi` byte-for-byte with the uploaded XPI.
- `scripts/sync_ptac.py` (if included) is an offline developer utility used only to refresh the static snapshot in `src/data/ptacSnapshot.js`; it is **never** invoked by `build.py` or at runtime.

## Security & Privacy Notes

- **Zero unsafe DOM/code sinks**: no `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`, or `createContextualFragment`; all UI is constructed via DOM APIs (`document.createElement`, `textContent`).
- **Zero remote code execution**: all logic is shipped inside the XPI package.
- **Zero telemetry / data collection**: `browser_specific_settings.gecko.data_collection_permissions.required` is `["none"]`; all user preferences stay local in `browser.storage.local`.
