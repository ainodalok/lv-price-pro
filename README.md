# LV Price Pro — Modern UI & Smart Search for Salidzini.lv & KurPirkt.lv

Open-source browser extension and userscript that replaces the legacy Web 1.0 interface of Latvia's two main price aggregators (**salidzini.lv** and **kurpirkt.lv**) right in place — with an instant **«Оригинал»** toggle whenever you want the native page back.

Built with zero runtime dependencies and zero `innerHTML` usage (100% safe DOM APIs, Shadow DOM isolation, zero CSS leaks). Works on desktop and mobile browsers from a single codebase.

![LV Price Pro UI preview](docs/images/preview.png)

---

## Install

### Option 1: Firefox (Desktop & Android) — Mozilla-signed `.xpi`
No developer mode or Tampermonkey required. Download the Mozilla-signed `.xpi` build from [GitHub Releases](https://github.com/ainodalok/lv-price-pro/releases):

- **Desktop Firefox:** Click `lv-price-pro-1.0.1-firefox-signed.xpi` on the release page (or save it and open `about:addons` → ⚙ → *Install Add-on From File...*).
- **Firefox for Android:** Download `lv-price-pro-1.0.1-firefox-signed.xpi` → *Settings → About Firefox* → tap the Firefox logo 5 times to unlock the Debug menu → *Settings → Install extension from file* → pick the `.xpi`.

### Option 2: Chrome / Edge / Brave / Vivaldi & Android Chromium browsers
1. Download `lv-price-pro-1.0.1-chromium.zip` from [GitHub Releases](https://github.com/ainodalok/lv-price-pro/releases).
2. **Desktop (Chrome / Edge / Brave / Vivaldi):** Unzip the archive → open `chrome://extensions` (or `edge://extensions`) → enable **Developer mode** → click **Load unpacked** → select the extracted folder.
3. **Android (Kiwi / Lemur / Edge Canary):** Open *Extensions* → enable *Developer mode* → *+ (from .zip/.crx)* → select `lv-price-pro-1.0.1-chromium.zip`.

### Option 3: iPhone / iPad (Safari) & Tampermonkey / Violentmonkey
1. Download `lv-price-pro-1.0.1.user.js` from [GitHub Releases](https://github.com/ainodalok/lv-price-pro/releases).
2. **iOS / iPadOS Safari:** Install the free **Userscripts** app from the App Store, enable it in *Settings → Safari → Extensions*, and drop `lv-price-pro-1.0.1.user.js` into its scripts folder.
3. **Any desktop/mobile browser with Tampermonkey or Violentmonkey:** Import `lv-price-pro-1.0.1.user.js`.

---

## Features

- **In-place Shadow DOM redesign + instant toggle:** Replaces search results and homepage cleanly on `salidzini.lv` and `kurpirkt.lv` without touching shop review or info pages (`/veikals/...`, contacts, etc.). Toggle **Оригинал** anytime.
- **Permanent shop blacklist & spam radar («Кто в выдаче»):** Default blacklist starts with `joom.com` and `anete.lv`. The sidebar shows every shop ranked by listing count (`joom.com · 47`) with 1-click **only this shop**, **hide for session**, and **permanent blacklist** (shared across both `salidzini.lv` and `kurpirkt.lv`, with undo toast and JSON export/import to sync PC and phone).
- **3 view modes + custom page size:** Switch between **Table** (ultra-compact), **List**, and **Grid**, set results per page (`30 / 50 / 100 / 200 / All`), and automatically preload 1–10 upstream pages in the background (instead of 38 items per page) plus on-demand `+ ещё 4 стр.`.
- **Hover-zoom & mobile lightbox:** Hover any small thumbnail on desktop for a smart viewport-clamped full-size preview; tap/click on mobile or desktop for a clean lightbox with title, price, and direct shop link.
- **Punctuation-aware & unit-aware search:**
  - Splits messy wholesaler feed titles cleanly (`16GB(2x8GB)/DDR5/6000MHz/CL36`, `8/256GB`, `ROG-STRIX-RTX4070-O12G`) while preserving decimals (`3.5mm`, `2.5"`, `15.6"`).
  - Normalizes `8 гб` ↔ `8gb` ↔ `8 GB` ↔ `8/256GB`, `1tb` ↔ `1000gb`, `usb-c` ↔ `type-c`, Latvian diacritics (`ā/ē/ī/š/č/ž`), and prevents false positives (`8 gb` will not match an `8-core 512GB` laptop).
  - Fixes KurPirkt's category-breadcrumb search pollution (e.g., DDR4 sticks no longer match `ddr5` just because the category says `DDR2, DDR3, DDR4, DDR5`).
  - **«Добор вариантов»** button fetches joined/split upstream spelling variants (`rtx 4070` + `rtx4070`, `16gb` + `16 gb`) and merges them.
- **Google-style search operators** (in both the main search bar and the 0 ms instant local filter):

| Operator | Example | What it does |
|---|---|---|
| `"..."` | `"ddr5 6000"` | Exact normalized phrase match |
| `-word` / `-"phrase"` | `-sodimm -case -"screen protector"` | Exclude terms or phrases |
| `(a \| b)` / `OR` | `rtx (4070 \| 4070ti) -super` | Logical OR and grouping |
| `price:a..b` / `>N` / `<N` | `price:150..350`, `>100` | Price range filter |
| `shop:` / `-shop:` | `-shop:joom,anete`, `shop:dateks,1a` | Per-query shop include/exclude |
| `rating>=N` | `rating>=4.5` | Minimum shop rating (`salidzini.lv`) |
| `stock:yes` / `fast:yes` | `stock:yes fast:yes` | In-stock / fast delivery only |
| `cat:` / `-cat:` | `cat:ram`, `-cat:aksesuari` | Category filter |
| `/regex/i` | `/cl3[0-6]/i` | Regular expression filter |

- **Price histogram («Убийца чехлов»):** Interactive 20-bucket price distribution chart with 1-click outlier floor detection (`✂ Отсечь мелочь`) to nuke cheap cases, cables, and glass from phone/hardware searches.
- **Anti-spam & extras:** Auto-hides `Reklama` / `Ieskaties` ads, `Без аксессуаров` (LV/EN/RU stop-words), `Без б/у` (`Lietots`), deduplication, per-shop cap (`Макс. 1–3 / магаз` with inline expander), `+ Доставка` total-price sorting, clickable manufacturer **SKU** pills (`KF560C36BBEK2-16`, `SM-S921B`, `MTP03PX/A`), quick price-check links to **Amazon.de** and **Idealo.de**, 1-click jump `⇄ KurPirkt / Salidzini` keeping your filters, saved compare shortlist, dark/light themes, and toolbar quick-search popup.

---

## Repo Layout

| Path | What it is |
|---|---|
| `src/core/tokenizer.js` | Punctuation-, decimal-, unit-, and diacritic-aware tokenizer + SKU extractor + variant generator |
| `src/core/queryParser.js` | Recursive-descent Google-style boolean operator parser & upstream query extractor |
| `src/core/filterEngine.js` | Filtering, relevance scoring, deduplication, shop spam radar, per-shop caps, and price histogram |
| `src/core/fetcher.js` | Polite same-origin multi-page HTML loader and query variant expander |
| `src/core/storage.js` | Cross-platform storage (`browser.storage.local` / `chrome.storage.local` / `GM.*` / `localStorage`) + JSON export/import |
| `src/adapters/salidzini.js` | Live DOM parser, pagination, rating, delivery, and ad detector for `salidzini.lv` |
| `src/adapters/kurpirkt.js` | Live DOM parser, pagination, stock, delivery, used-item, and promo detector for `kurpirkt.lv` |
| `src/ui/` | Shadow DOM UI built purely with safe DOM APIs (`dom.js`, `icons.js`, `hoverZoom.js`, `priceHistogram.js`, `app.js`, `styles.css`) |
| `src/popup/` | Browser toolbar quick-search popup for Chromium & Firefox |
| `build.py` | Zero-dependency Python 3.10+ multi-target builder (Chromium, Firefox, Userscript, AMO source archive) |
| `tests/` | 14-case V8 unit test suite (`unit_tests.js`) and local fixture test server (`test_server.py`) |

---

## Building & Testing from Source

Requires only **Python 3.10+** (standard library only, no Node.js or npm dependencies):

```bash
python3 build.py
```

Outputs:
- `dist/chromium/` and `dist/lv-price-pro-chromium.zip`
- `dist/firefox/` and `dist/lv-price-pro-firefox.xpi`
- `dist/userscript/lv-price-pro.user.js`
- `dist/lv-price-pro-source.zip` (clean source bundle for Mozilla AMO signing)

To run the local unit test suite and interactive fixture preview:

```bash
python3 tests/test_server.py 8765
```

Then open:
- `http://127.0.0.1:8765/tests/unit_tests.html` (14 automated unit tests)
- `http://127.0.0.1:8765/kingston-16gb-ddr5` (Salidzini.lv fixture)
- `http://127.0.0.1:8765/cena.php?q=iphone+15` (KurPirkt.lv fixture)

---

## License & Disclaimer

Licensed under the MIT License ([LICENSE](LICENSE)).

This is an independent open-source project and is not affiliated with, sponsored by, or endorsed by `Salidzini.lv` or `KurPirkt.lv`. All trademarks belong to their respective owners.
