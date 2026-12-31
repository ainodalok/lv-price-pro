// Comprehensive 53-test V8 unit suite covering tokenizer, operators, parsers,
// security/ReDoS/storage hardening, Cloudflare safety, real iPhone 18 listings,
// v1.4.0 PTAC Shield/Honest Pricing/StagingBuffer, v1.5.0 Stemmer/Spec Ontology/
// Baymard Facets/Canonical Model Grouping/Accessory Classifier v4/Unit-Price Pipeline,
// and v2.0.0 Omnibus 30d/Backup v2/Sparklines/MAD Anomalies/EU Parity/Cart/ISOP/Meta-Search.

import { parseWithFallback } from '../src/adapters/fallbackParser.js';
import { kurpirktAdapter } from '../src/adapters/kurpirkt.js';
import {
  parseDaysRange,
  parseEuroNumber,
  parseShippingDetails,
  salidziniAdapter,
} from '../src/adapters/salidzini.js';
import {
  MAX_CART_SLOTS,
  MAX_OFFERS_PER_SLOT,
  buildCartSlotFromItem,
  removeCartSlot,
  sanitizeCart,
  upsertCartSlot,
} from '../src/core/cartStore.js';
import { DEFAULT_SETTINGS, TRUSTED_LV_SHOPS } from '../src/core/constants.js';
import { checkVariantVeto, groupItemsByModel, normalizeSku } from '../src/core/entityResolver.js';
import { clearHostCooldown, getGateStatus, isFirefoxContentSandbox, isXrayLockError, shouldUseWebLocks } from '../src/core/fetchGate.js';
import {
  applyPipeline,
  buildPriceHistogram,
  computeBayesianRating,
  computeCohortPriceAnomalies,
  getEffectivePrice,
  isDeliveryCostUnknown,
  isLikelyAccessory,
} from '../src/core/filterEngine.js';
import { solveBasketIsop } from '../src/core/isopSolver.js';
import {
  buildSecondarySearchUrl,
  getMetaSearchCapabilities,
  getSecondaryAdapter,
  mergeCrossSiteOffers,
} from '../src/core/metaSearch.js';
import {
  exportOmnibusSnapshot,
  getEpochDay,
  getHistorySkuKeyForItem,
  getOmnibusSeries,
  getOmnibusStats,
  mergeOmnibusStores,
  recordItemsToOmnibus,
  resetOmnibusForTests,
} from '../src/core/omnibusStore.js';
import { matchPtacShop } from '../src/core/ptacMatcher.js';
import {
  evaluateQuery,
  extractMinPriceFromQuery,
  extractUpstreamQuery,
  isSafeRegexPattern,
  parseQuery,
} from '../src/core/queryParser.js';
import { classifyResponseError, isChallengeDocument, parseRetryAfterMs } from '../src/core/safety.js';
import { extractShopLegalInfo } from '../src/core/shopLegalCache.js';
import { canonicalShop } from '../src/core/shopNormalizer.js';
import {
  buildFacetGroups,
  computeUnitPrice,
  extractSpecs,
  matchesSelectedFacets,
} from '../src/core/specExtractor.js';
import { StagingBuffer } from '../src/core/stagingBuffer.js';
import {
  PROTECTED_BRAND_SET,
  isFuzzySafePair,
  isOsaLe1,
  latvianStem,
  repairMixedScript,
  russianStem,
  stemToken,
} from '../src/core/stemmer.js';
import {
  exportSettingsJson,
  mergeSettings,
  parseImportedBackupJson,
} from '../src/core/storage.js';
import { buildSearchIndex, extractSkus, generateQueryVariants } from '../src/core/tokenizer.js';
import { PTAC_SNAPSHOT } from '../src/data/ptacSnapshot.js';
import { safeUrl } from '../src/ui/dom.js';
import {
  AMAZON_DE_FREE_SHIP_EUR,
  EU_OSS_VAT_DIVISOR,
  buildGeizhalsUrl,
  buildHagglezonUrl,
  computeAmazonDeParity,
} from '../src/ui/formatters.js';
import { createOmnibusBadgeNode, createSparklineNode } from '../src/ui/sparkline.js';

export function runAllTests() {
  const results = [];
  function test(name, fn) {
    try {
      fn();
      results.push({ name, pass: true });
    } catch (err) {
      results.push({ name, pass: false, error: String(err.message || err) });
    }
  }
  function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'Assertion failed');
  }
  function makeItem(title, extra = {}) {
    return {
      id: extra.id || `id_${title.slice(0, 20)}_${extra.price ?? 200}`,
      source: extra.source || 'salidzini',
      title,
      shop: extra.shop || 'dateks.lv',
      shopUrl: extra.shopUrl || '',
      canonicalShop: extra.canonicalShop || '',
      price: extra.price ?? 200,
      deliveryCost: extra.deliveryCost ?? null,
      serviceFee: extra.serviceFee ?? null,
      freeShippingThreshold: extra.freeShippingThreshold ?? null,
      deliveryDaysMin: extra.deliveryDaysMin ?? null,
      deliveryDaysMax: extra.deliveryDaysMax ?? null,
      pickupAvailable: extra.pickupAvailable ?? false,
      pickupFee: extra.pickupFee ?? null,
      pickupDaysMin: extra.pickupDaysMin ?? null,
      pickupDaysMax: extra.pickupDaysMax ?? null,
      isVatZero: extra.isVatZero ?? false,
      nativeUnitPrice: extra.nativeUnitPrice ?? null,
      category: extra.category || '',
      rating: extra.rating !== undefined ? extra.rating : 4.5,
      reviews: extra.reviews !== undefined ? extra.reviews : '',
      url: extra.url || '',
      stockText: extra.stockText || '',
      deliverySummary: extra.deliverySummary || '',
      ...(extra.skus !== undefined ? { skus: extra.skus } : {}),
      inStock: extra.inStock ?? true,
      isSponsored: extra.isSponsored ?? false,
      isUsed: extra.isUsed ?? false,
      deliverySpeed: extra.deliverySpeed ?? null,
      _index: buildSearchIndex(title),
    };
  }

  test('Punctuation-joined RAM title: 16GB(2x8GB)/DDR5/6000MHz/CL36', () => {
    const item = makeItem('Kingston FURY Beast 16GB(2x8GB)/DDR5/6000MHz/CL36');
    assert(evaluateQuery(parseQuery('ddr5 6000'), item), 'Should match ddr5 6000');
    assert(evaluateQuery(parseQuery('16 gb cl36'), item), 'Should match 16 gb cl36');
    assert(evaluateQuery(parseQuery('8 гб'), item), 'Should match 8 гб inside 2x8GB');
    assert(evaluateQuery(parseQuery('ddr 5'), item), 'Should match ddr 5');
    assert(!evaluateQuery(parseQuery('ddr4'), item), 'Must NOT match ddr4');
  });

  test('Slash RAM/ROM pattern & Cyrillic units (8/256GB, 8/256гб, 2х8гб)', () => {
    const item = makeItem('Samsung Galaxy S24 5G,8/256GB,Black(SM-S921B)');
    assert(evaluateQuery(parseQuery('8 gb 256 gb'), item), 'Should match 8 gb 256 gb');
    assert(evaluateQuery(parseQuery('8gb 256gb'), item), 'Should match 8gb 256gb');
    assert(evaluateQuery(parseQuery('s24 sm-s921b'), item), 'Should match model + SKU');
    assert(!evaluateQuery(parseQuery('12 gb'), item), 'Must NOT match 12 gb');

    const cyr = makeItem('Samsung Galaxy S24 8/256гб + Kingston 2х8гб');
    assert(evaluateQuery(parseQuery('8 гб 256 gb'), cyr), 'Cyrillic slash 8/256гб should index 8gb & 256gb');
    assert(evaluateQuery(parseQuery('2x8gb'), cyr), 'Cyrillic kit 2х8гб should match 2x8gb');
  });

  test('No false positive on 8-core 512GB & no single-letter unit corruption ("15 в риге")', () => {
    const item = makeItem('Lenovo Laptop 8 Core CPU 512GB SSD');
    assert(!evaluateQuery(parseQuery('8 gb'), item), '8 gb must NOT match 8 Core ... 512GB');
    assert(evaluateQuery(parseQuery('512 gb'), item), '512 gb MUST match 512GB');

    const up = extractUpstreamQuery('iphone 15 в риге');
    assert(!up.includes('15v'), `Must NOT turn "15 в" into 15v, got "${up}"`);
    const upA = extractUpstreamQuery('iphone 15 a grade');
    assert(!upA.includes('15a'), `Must NOT turn "15 a" into 15a, got "${upA}"`);
  });

  test('Decimal preservation: 3.5mm, 3,5mm, 5600MT/s, 27 collas', () => {
    const item = makeItem('Audio Cable 3,5mm Jack 2,0m 27" Monitor 5600MHz');
    assert(evaluateQuery(parseQuery('3.5mm'), item), '3.5mm matches 3,5mm');
    assert(evaluateQuery(parseQuery('3.5 mm'), item), '3.5 mm matches 3,5mm');
    assert(evaluateQuery(parseQuery('2.0m'), item), '2.0m matches 2,0m');
    assert(evaluateQuery(parseQuery('5600mt/s'), item), '5600mt/s matches 5600MHz');
    assert(evaluateQuery(parseQuery('27 collas'), item), '27 collas matches 27"');
    const unrelated = makeItem('3 years warranty 5mm screw');
    assert(!evaluateQuery(parseQuery('3.5mm'), unrelated), '3.5mm must NOT match 3 ... 5mm');
  });

  test('Bidirectional tech synonyms (type-c <-> USB-C, 1080p <-> FHD, uhd <-> 4K)', () => {
    const usbcItem = makeItem('Anker Hub USB-C 4K 60Hz FHD');
    assert(evaluateQuery(parseQuery('type-c'), usbcItem), 'type-c must match USB-C');
    assert(evaluateQuery(parseQuery('type c'), usbcItem), 'type c must match USB-C');
    assert(evaluateQuery(parseQuery('1080p'), usbcItem), '1080p must match FHD');
    assert(evaluateQuery(parseQuery('full hd'), usbcItem), 'full hd must match FHD');
    assert(evaluateQuery(parseQuery('uhd'), usbcItem), 'uhd must match 4K');
  });

  test('Exact phrase boundaries & hyphen normalization ("8gb" != "128GB", "rog strix" == "ROG-STRIX")', () => {
    const phone = makeItem('Apple iPhone 15 128GB Black');
    assert(!evaluateQuery(parseQuery('"8gb"'), phone), '"8gb" must NOT match "128GB"');
    assert(evaluateQuery(parseQuery('"128gb"'), phone), '"128gb" must match "128GB"');
    const gpu = makeItem('ASUS ROG-STRIX-RTX4070-O12G-GAMING');
    assert(evaluateQuery(parseQuery('"rog strix"'), gpu), '"rog strix" must match ROG-STRIX');
    assert(evaluateQuery(parseQuery('rtx 4070'), gpu), 'rtx 4070 matches RTX4070');
  });

  test('Negated terms do not over-match (-pro != Procesors, -mini != Alumīnija, -lite != EliteBook)', () => {
    const cpu = makeItem('Intel Core i7 Procesors Alumīnija EliteBook');
    assert(evaluateQuery(parseQuery('-pro -mini -lite'), cpu), 'Negations must NOT exclude Procesors/Alumīnija/EliteBook');
    const proPhone = makeItem('Apple iPhone 18 Pro 256GB');
    assert(!evaluateQuery(parseQuery('-pro'), proPhone), '-pro MUST still exclude exact Pro');
  });

  test('Chaotic user inputs: trailing "-", stray ")", spaced slashes, inverted price:500..100, /regex/g', () => {
    const a = makeItem('Kingston Fury Beast DDR5 6000MHz CL36', { shop: 'Būvserviss.lv', price: 240, rating: 4.8 });
    const b = makeItem('Kingston Fury Beast DDR5 6000MHz CL30', { shop: '1a.lv', price: 290, rating: 4.2 });

    assert(evaluateQuery(parseQuery('kingston -'), a), 'Trailing "-" mid-typing must not wipe results');
    assert(evaluateQuery(parseQuery('Kingston - DDR5'), a), 'Pasted " - " separator must not wipe results');
    assert(evaluateQuery(parseQuery('(6000)) ddr5 price:200..300'), a), 'Stray ")" must not drop trailing clauses');
    assert(evaluateQuery(parseQuery('price:300..200'), a), 'Inverted price:300..200 auto-swaps cleanly');
    assert(evaluateQuery(parseQuery('price:200€..300€ shop:buvserviss rating>4'), a), 'Euro sign, diacritic shop, rating>4 work');
    assert(evaluateQuery(parseQuery('Kingston / DDR5 / 6000MHz'), a), 'Spaced slashes must not parse as regex');

    // Stateful /g flag stripped so every matching item passes!
    const regQ = parseQuery('/ddr5/gi');
    assert(evaluateQuery(regQ, a) && evaluateQuery(regQ, b), '/ddr5/gi must match BOTH items without alternating');
  });

  test('ReDoS & recursion-depth security guards', () => {
    assert(!isSafeRegexPattern('(a+)+$'), 'Nested quantifier ReDoS must be rejected');
    assert(!isSafeRegexPattern('(a|aa)+b'), 'Quantified alternation ReDoS must be rejected');
    assert(!isSafeRegexPattern('a{1,500}'), 'Huge quantifier bound must be rejected');
    assert(isSafeRegexPattern('cl3[0-6]'), 'Safe user regex must be allowed');

    const deep = '('.repeat(3000) + 'ddr5' + ')'.repeat(3000);
    const parsed = parseQuery(deep);
    assert(parsed !== null, 'Deeply nested parens must not throw stack overflow');
  });

  test('AST-based extractUpstreamQuery & extractMinPriceFromQuery (OR & NOT_GROUP)', () => {
    assert(extractUpstreamQuery('rtx (4070 | 4070ti) -super -shop:joom') === 'rtx', 'Must NOT flatten OR branches into AND');
    assert(extractUpstreamQuery('rtx 4070 -super -(ti | laptop) "12gb" price:400..700') === 'rtx 4070 12gb', 'Keeps outer positive words');
    assert(extractMinPriceFromQuery('iphone 18 price:500..2000') === 500, 'Extracts 500');
    assert(extractMinPriceFromQuery('iphone -(price:500..900)') === null, 'Negated group must NOT extract min price');
    assert(extractMinPriceFromQuery('(price:100..200 | price:500..900)') === 100, 'OR takes lowest floor');
    assert(extractMinPriceFromQuery('samsung | (iphone price:800..1500)') === null, 'Unbounded OR branch returns null');
    assert(extractMinPriceFromQuery('price:0.5..10') === null, 'Sub-1€ floor returns null');
  });

  test('KurPirkt category pollution bug prevented + cross-site minRating does NOT nuke KurPirkt', () => {
    const ddr4Item = makeItem('Kingston DDR4 - 16GB - 3600 - CL - 17 Beast Dual Kit', {
      source: 'kurpirkt',
      rating: null,
      category: 'Atmiņa DIMM, DDR2, DDR3, DDR4, DDR5',
    });
    const res1 = applyPipeline([ddr4Item], { localQuery: 'ddr5', hideSponsored: false, blacklistedShops: [], siteSupportsRatings: false });
    assert(res1.items.length === 0, 'DDR4 title must NOT match ddr5 via category breadcrumb');

    const res2 = applyPipeline([ddr4Item], { minRating: 4.5, hideSponsored: false, blacklistedShops: [], siteSupportsRatings: false });
    assert(res2.items.length === 1, 'Salidzini minRating=4.5 must NOT wipe out KurPirkt items (rating: null)');
  });

  test('SKU extraction: long SKUs, dotted SKUs, Apple SKUs, zero trailing-hyphen garbage', () => {
    assert(extractSkus('Kingston Fury KF560C36BBEAK2-16').includes('KF560C36BBEAK2-16'), 'Standard SKU');
    assert(extractSkus('Apple iPhone 15, 6/128GB, Black (MTP03PX/A)').includes('MTP03PX/A'), 'Apple SKU');
    assert(extractSkus('ASUS ROG-STRIX-RTX4070-O12G-GAMING').includes('ROG-STRIX-RTX4070-O12G-GAMING'), 'Long GPU SKU');
    assert(extractSkus('Acer Aspire 5 NX.K9XEL.002').includes('NX.K9XEL.002'), 'Dotted Acer SKU');
    const noGarbage = extractSkus('ASUS RTX4070-Gaming 256GB-Black DDR5-6000 CL36-36-36 80PLUS-GOLD 2560X1440P');
    assert(noGarbage.length === 0, `Should not extract spec/trailing-hyphen garbage, got ${JSON.stringify(noGarbage)}`);
  });

  test('parseEuroNumber handles thousands separators & edge formats', () => {
    assert(parseEuroNumber('349,99 €') === 349.99, 'Standard comma');
    assert(parseEuroNumber('1 429,00 €') === 1429, 'Space thousands');
    assert(parseEuroNumber('1,429.00 €') === 1429, 'Comma thousands + dot decimal');
    assert(parseEuroNumber('1.429,00 €') === 1429, 'Dot thousands + comma decimal');
    assert(parseEuroNumber('3099.00 €*') === 3099, 'Trailing star');
    assert(parseEuroNumber('PVN 0% 349,99 €') === 349.99, 'Leading PVN 0% ignored in favor of € price');
  });

  test('Pipeline: dedup preserves long distinct variants, maxPerShop attaches extras ONCE, histogram handles min===max', () => {
    const long1 = makeItem('Mobilais telefons Samsung Galaxy S24 Ultra 5G Dual SIM (SM-S928B) 6.8" Dynamic AMOLED 2X 120Hz 12GB/256GB Titanium Gray', { id: 'l1', shop: 'dateks.lv', price: 1199 });
    const long2 = makeItem('Mobilais telefons Samsung Galaxy S24 Ultra 5G Dual SIM (SM-S928B) 6.8" Dynamic AMOLED 2X 120Hz 12GB/256GB Titanium Black', { id: 'l2', shop: 'dateks.lv', price: 1199 });
    const long3 = makeItem('Mobilais telefons Samsung Galaxy S24 Ultra 5G Dual SIM (SM-S928B) 6.8" Dynamic AMOLED 2X 120Hz 12GB/256GB Titanium Violet', { id: 'l3', shop: 'dateks.lv', price: 1199 });

    const res = applyPipeline([long1, long2, long3], { deduplicate: true, maxPerShop: 2, blacklistedShops: [] });
    assert(res.stats.duplicatesRemoved === 0, 'Long titles differing past 80 chars must NOT collide in dedup');
    assert(res.items.length === 2, 'maxPerShop=2 should show 2 items');
    assert(res.items[0]._shopExtras === null, 'First shown card must NOT carry duplicate _shopExtras');
    assert(res.items[1]._shopExtras?.length === 1, 'Only last shown card carries _shopExtras');

    const singlePriceHist = buildPriceHistogram([long1, long2], false);
    assert(singlePriceHist.buckets.length === 1 && singlePriceHist.buckets[0].from === 1199 && singlePriceHist.buckets[0].to === 1199, 'min===max must produce 1 clean bucket');
  });

  test('Storage schema hardening blocks DoS perPage, null pinnedItems, huge autoLoadPages & __proto__', () => {
    const poisoned = JSON.parse('{"perPage": 1e-320, "autoLoadPages": 9999, "pinnedItems": [null, {"id":"x","title":"ok","url":"javascript:alert(1)"}], "__proto__": {"polluted": true}}');
    const clean = mergeSettings(poisoned);
    assert(clean.perPage === 100, `Invalid perPage should fall back to 100, got ${clean.perPage}`);
    assert(clean.autoLoadPages === 10, `autoLoadPages should clamp to 10, got ${clean.autoLoadPages}`);
    assert(clean.pinnedItems.length === 1 && clean.pinnedItems[0].url === '', 'Null pinned item dropped & javascript: URL stripped');
    assert(!Object.prototype.hasOwnProperty.call(clean, '__proto__'), 'Must not copy own __proto__');
  });

  test('Salidzini parser: Reklama, delivery free threshold, Nav noliktavā, Lietots badge', () => {
    const html = `<!doctype html><html><body><main>
      <div class="search-stats"><div><span><b>447</b> preces</span></div></div>
      <article>
        <a class="shop" href="/veikals/220.lv"><strong>220.lv</strong><span class="rating-4">9.3K</span></a>
        <a class="product recommended" href="/click.php?itemid=95712851653">
          <img class="main" src="https://static.salidzini.lv/img/17/3c/360/95712851653/ram.webp">
          <h2><b>Lietots</b> KINGSTON 16GB DDR5 KCP556SS8-16</h2>
          <span>Operatīvā atmiņa (RAM)</span>
          <data>\n  347,59 €<span title="Lojalitātes"></span></data>
          <div class="delivery"><i class="fa-solid fa-truck" title="Bezmaksas piegāde no 50€"></i><i class="fa-solid fa-box" title="Noliktavā: Nav noliktavā"></i></div>
        </a>
      </article>
      <div class="paging"><div><span>Rezultāti: 1 - 38 no 447</span><span>(12 lapas)</span></div></div>
    </main></body></html>`;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const parsed = salidziniAdapter.parseDocument(doc, 'https://www.salidzini.lv/kingston-16gb-ddr5');
    const it = parsed.items[0];
    assert(it.price === 347.59, `Price parse failed: ${it.price}`);
    assert(it.isUsed === true, '<b>Lietots</b> must set isUsed=true');
    assert(it.inStock === false, '"Nav noliktavā" must set inStock=false');
    assert(it.deliveryCost === null, '"Bezmaksas piegāde no 50€" must NOT parse 50€ as shipping cost');
  });

  test('KurPirkt parser: siteLowPrice/siteHighPrice, trailing *, Lietots', () => {
    const html = `<!doctype html><html><body>
      <div class="main_container">
        <div id="head_resultcount">Atrastas: <span itemprop="offerCount">817</span> preces <b>50</b> veikalos Cena no <b><span itemprop="lowPrice">225.00</span> €</b> līdz <b><span itemprop="highPrice">2492.00</span> €</b></div>
        <div class="precebloks" itemprop="offers" itemscope itemtype="http://schema.org/Offer">
          <div class="oneproduct regularblock">
            <a target="_blank" href="/out.php?pid=1683167973&amp;sid=2808&amp;q=kingston">
              <div class="title"><h2><span style="color:#dd0000">Lietots</span> Kingston DDR4 16GB</h2></div>
              <div class="path">Atmiņa DIMM</div>
              <div class="image"><img src="https://i.electrobase.lv/img.jpg" class="resimg"></div>
            </a>
            <div class="shop">
              <div class="name"><a href="veikals.php?shop=Electrobase.lv"><span itemprop="seller">Electrobase.lv</span></a></div>
              <div class="stock">Noliktavā: <span>10</span></div>
              <div class="delivery"><a href="https://electrobase.lv/deliv">Piegāde no: <span>2.50€</span></a></div>
            </div>
            <div class="price"><span itemprop="price">195.99</span> <span>€</span></div>
          </div>
        </div>
      </div>
      <div class="paging"><font>1 - 38 , kopā: 817</font><font>(21 lapas)</font></div>
    </body></html>`;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const parsed = kurpirktAdapter.parseDocument(doc, 'https://www.kurpirkt.lv/cena.php?q=kingston');
    assert(parsed.siteLowPrice === 225 && parsed.siteHighPrice === 2492, 'Site price range parsed');
    assert(parsed.items[0].price === 195.99 && parsed.items[0].isUsed === true && parsed.items[0].inStock === true, 'Item parsed');
  });

  test('Cloudflare / CAPTCHA safety guard: localized RU/LV detected, real product "Just a Moment" allowed', () => {
    const cfRu = new DOMParser().parseFromString('<html><head><title>Один момент...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>', 'text/html');
    assert(isChallengeDocument(cfRu) === true, 'Localized RU Cloudflare challenge must be detected');

    const cfLv = new DOMParser().parseFromString('<html><head><title>Tikai mirkli...</title></head><body><div>Apstipriniet, ka esat cilvēks</div></body></html>', 'text/html');
    assert(isChallengeDocument(cfLv) === true, 'Localized LV Cloudflare challenge must be detected');

    const realBook = new DOMParser().parseFromString('<html><head><title>Just a Moment cena - Salidzini.lv</title></head><body><form id="search_form"><input id="q"></form><main><article></article></main></body></html>', 'text/html');
    assert(isChallengeDocument(realBook) === false, 'Legitimate search for "Just a Moment" must NOT trigger challenge guard');
  });

  test('4-layer accessory detector: real iPhone 18 accessories caught, zero false positives on real electronics', () => {
    const realProducts = [
      makeItem('Mobilais telefons Apple iPhone 18 Pro MJRT4HX/A, 256 GB, glacier krās', { category: 'Mobilie telefoni un aksesuāri > Viedtālruņi > Apple' }),
      makeItem('Apple iPhone 18 Pro Max, 2 TB, sudraba - Viedtālruņis, MJY34HX/A', { category: 'Mobilie telefoni un aksesuāri' }),
      makeItem('Apple AirPods Pro 2 with MagSafe Charging Case'),
      makeItem('Samsung Galaxy S24 Gorilla Glass Victus 8/256GB'),
      makeItem('TP-Link Archer AX55 Dual-Band Wi-Fi 6 Router'),
      makeItem('Need for Speed Unbound PS5'),
      makeItem('Logitech C920 Fixed-Focus Webcam 1080p'),
    ];
    for (const p of realProducts) {
      assert(!isLikelyAccessory(p, 'iphone 18 speed router'), `False positive on real product: ${p.title}`);
    }

    const realAccessories = [
      makeItem('TFO Rūdīts 2,5D stikls iPhone 16 Pro / 17 / 17 Pro / 18 / 18 Pro'),
      makeItem('Etteri rūdītais stikls 9D iPhone 16 Pro / 17 / 17 Pro / 18 / 18 Pro 6,3"'),
      makeItem('Etteri rūdītais stikls 9D iPhone 16 Pro Max / 17 Pro Max / 18 Pro Max 6,9"'),
      makeItem('SCREENOR SMART IPHONE 18 PRO / 17 PRO'),
      makeItem('Tech-Protect Basicmag Magsafe iPhone 17 Pro / 18 Pro matte light blue'),
      makeItem('TECH-PROTECT MAGPEAK MAGSAFE CC IPHONE 17 PRO MAX / 18 PRO MA'),
      makeItem('Tech-Protect Magmat Magsafe CC do iPhone 17 Pro Max / 18 Pro Max light blue/clear'),
      makeItem('Crong Privacy 3D Armour Glass iPhone 18 Pro Max'),
      makeItem('Arc Pulse - titanový ochranný rám na iPhone 18 Pro, onyxově černý'),
      makeItem('Aizsargvāciņš Arc Pulse Titanium iPhone 18 Pro Onyx Black'),
      makeItem('Чехол для iPhone 18 Pro силиконовый'),
      makeItem('Apple iPhone 18 Pro OLED displejs ar skārienjūtīgo paneli ServicePack'),
      makeItem('Random Brand Item iPhone 18', { category: 'Vāciņi « Aksesuāri « Telefoni' }),
    ];
    for (const a of realAccessories) {
      assert(isLikelyAccessory(a, 'iphone 18'), `Missed real accessory: ${a.title}`);
    }

    // Searching "stikla tējkanna" must auto-exempt stikl* so glass kettles are NOT hidden!
    assert(
      !isLikelyAccessory(makeItem('Philips Elektriskā stikla tējkanna 1.7L'), 'stikla tējkanna'),
      'Explicit search for "stikla" must auto-exempt stikl* prefix'
    );

    // Custom editable prepositions & category leaves (Layer 3 & Layer 4)
    assert(
      isLikelyAccessory(makeItem('Ultra Dock compatible iPhone 18'), 'iphone 18', { accessoryPrepositions: ['compatible'] }),
      'Custom preposition "compatible" must catch item'
    );
    assert(
      !isLikelyAccessory(makeItem('Random item priekš iPhone 18'), 'iphone 18', { accessoryPrepositions: ['for'] }),
      'Removing "priekš" from custom prepositions must stop matching it'
    );
    assert(
      isLikelyAccessory(makeItem('Mystery Box iPhone 18', { category: 'Telefoni > Dāvanas un sīkumi' }), 'iphone 18', { accessoryCategories: ['davanas*'] }),
      'Custom leaf category pattern "davanas*" must catch item'
    );

    // v1.1 -> v1.3 migration removes overbroad stikl*, adds precise screen glass & Baltic brands, preserves custom words
    const migrated = mergeSettings({
      rulesVersion: 1,
      accessoryStopwords: ['customword', 'vacin*', 'stikl*'],
      accessoryBrands: ['custombrand', 'roar'],
    });
    assert(!migrated.accessoryStopwords.includes('stikl*'), 'v1.3 migration must remove bare stikl*');
    assert(migrated.accessoryStopwords.includes('ruditais stikls'), 'v1.3 migration must add ruditais stikls');
    assert(migrated.accessoryStopwords.includes('customword'), 'v1.3 migration must preserve existing custom words');
    assert(migrated.accessoryBrands.includes('etteri') && migrated.accessoryBrands.includes('screenor'), 'v1.3 migration must add etteri & screenor');
    assert(!migrated.accessoryBrands.includes('roar'), 'v1.3 migration must remove roar false-positive brand');
    assert(migrated.accessoryPrepositions.includes('priekš') && migrated.accessoryCategories.includes('vacin*'), 'v1.3 migration populates prepositions & categories');

    // Explicit user customization (accessoryRulesCustom: true) is NEVER overwritten
    const customKept = mergeSettings({
      rulesVersion: 1,
      accessoryRulesCustom: true,
      accessoryStopwords: ['onlythis'],
    });
    assert(customKept.accessoryStopwords.length === 1 && customKept.accessoryStopwords[0] === 'onlythis', 'Custom rules must not be overwritten');

    // Negated "-stikls" must NOT disable the accessory rule!
    assert(
      isLikelyAccessory(makeItem('TFO Rūdīts 2,5D stikls iPhone 18'), 'iphone 18 -stikls'),
      'Negated -stikls must NOT exempt stikls from accessory filter'
    );
    // Explicitly searching "tech-protect" MUST allow Tech-Protect items
    assert(
      !isLikelyAccessory(makeItem('Tech-Protect Basicmag Magsafe iPhone 18 Pro matte blue'), 'tech-protect iphone 18'),
      'Explicitly searched accessory brand must NOT be hidden'
    );
  });

  test('v1.3.0 P0-1: Anchored synonyms NEVER delete adjacent query words (airpods usb-c, kingston sodimm, usb-c kabelis)', () => {
    const airpods = makeItem('Apple AirPods Pro 3 USB-C White');
    const otherUsbc = makeItem('Anker PowerBank USB-C 20000mAh');
    assert(evaluateQuery(parseQuery('airpods usb-c'), airpods), 'airpods usb-c matches AirPods USB-C');
    assert(!evaluateQuery(parseQuery('airpods usb-c'), otherUsbc), 'airpods usb-c must NOT match Anker USB-C (airpods must not be deleted!)');
    assert(extractUpstreamQuery('airpods usb-c').includes('airpods'), `extractUpstreamQuery must keep airpods: ${extractUpstreamQuery('airpods usb-c')}`);
    assert(extractUpstreamQuery('kingston sodimm').includes('kingston'), 'extractUpstreamQuery must keep kingston');
    assert(extractUpstreamQuery('usb-c kabelis').includes('kabelis'), 'extractUpstreamQuery must keep kabelis');

    // Explicitly searching "usb-c kabelis" must NOT hide USB-C cables when hideAccessories is ON
    assert(
      !isLikelyAccessory(makeItem('Ugreen USB-C kabelis 2m 100W'), 'usb-c kabelis'),
      'Explicit "usb-c kabelis" search must NOT hide USB-C cables'
    );
  });

  test('v1.3.0 P0-2/3/4: Zero false positives on glass kettles, AirPods Pro 3 (» & Piederumi), selective exemptions', () => {
    assert(
      !isLikelyAccessory(makeItem('LAMART LT 7058 stikla elektriskā tējkanna 1.7 L'), 'tējkanna'),
      'Glass kettle must NOT be hidden when searching tējkanna'
    );
    assert(
      !isLikelyAccessory(makeItem('Apple AirPods Pro 3 with MagSafe Charging Case (USB-C) White MFHP4', { category: 'Piederumi « Telefoni, planšetdatori' }), 'airpods pro'),
      'Genuine AirPods Pro 3 with MagSafe Charging Case must NOT be hidden by Piederumi leaf'
    );
    assert(
      !isLikelyAccessory(makeItem('Apple AirPods Pro 3 (MFHP 4 ZM/A)', { category: 'Mobilie telefoni » Mobilo telefonu aksesuāri » Apple iPhone » Austiņas' }), 'airpods pro'),
      'Forward » breadcrumb must extract leaf Austiņas, not ancestor aksesuāri'
    );
    assert(
      isLikelyAccessory(makeItem('AirPods Pro 2 Silicone Cover Charging Case'), 'airpods pro'),
      'Selective exemption must STILL catch Silicone Cover even when Charging Case is mentioned'
    );
    assert(
      !isLikelyAccessory(makeItem('Apple iPhone 16 Pro (256 GB) - Built for Apple Intelligence'), 'apple iphone 16'),
      'Built for Apple Intelligence must NOT trigger compatibility preposition'
    );
    assert(
      !isLikelyAccessory(makeItem('Canon EOS 5D Mark IV Body'), 'canon eos'),
      'Canon EOS 5D must NOT be hidden as glass'
    );
    assert(
      isLikelyAccessory(makeItem('Silikona futrālis iPhone 17'), 'iphone 17'),
      'Fixed futral* must catch Latvian futrālis'
    );
    assert(
      !isLikelyAccessory(makeItem('Стеклянный чайник Bosch TWK 1.5 л'), 'чайник'),
      'Russian glass kettle must NOT be hidden after replacing broad стекл*'
    );
    assert(
      isLikelyAccessory(makeItem('Защитное стекло 9H iPhone 17'), 'iphone 17'),
      'Russian protective glass phrase_regex must STILL catch защитное стекло'
    );
    assert(
      isLikelyAccessory(makeItem('Ekrāna stikliņš Samsung S25'), 'samsung s25'),
      'Multi-word wildcard ekrana stikl* must catch ekrāna stikliņš'
    );
    const v3Mig = mergeSettings({
      rulesVersion: 2,
      accessoryRulesCustom: false,
      accessoryStopwords: ['aizsarg*', 'stikl*', 'стекл*', 'futlar*'],
      accessoryCategories: ['aksesuar*', 'futlar*'],
      pinnedItems: [{ id: 'p1', title: 'Kettle', price: 5.77, deliveryCost: 3.5, serviceFee: 2.99 }],
    });
    assert(!v3Mig.accessoryStopwords.includes('stikl*') && !v3Mig.accessoryStopwords.includes('стекл*'), 'v3 migration removes broad stikl* and стекл*');
    assert(v3Mig.accessoryCategories.includes('futral*') && !v3Mig.accessoryCategories.includes('futlar*'), 'v3 migration fixes futlar* -> futral* in categories');
    assert(v3Mig.pinnedItems[0]?.serviceFee === 2.99, `pinnedItems must preserve serviceFee, got ${v3Mig.pinnedItems[0]?.serviceFee}`);
  });

  test('v1.3.0 P0-5: Modern 1-digit Apple SKUs extracted & Kingston DDR5 SKUs not evicted by 288-PIN/PC5-44800', () => {
    assert(extractSkus('Apple iPhone 17e 256GB MHRX4HX/A').includes('MHRX4HX/A'), '1-digit Apple iPhone 17 SKU');
    assert(extractSkus('Apple iPhone 18 Pro MJRR4HX/A-APPLE').includes('MJRR4HX/A'), 'Apple SKU with -APPLE suffix');
    assert(extractSkus('Apple AirPods Pro 3 MFHP4ZM/A').includes('MFHP4ZM/A'), 'Apple AirPods SKU');
    const ramSkus = extractSkus('Kingston ValueRAM DDR5 16GB DIMM 288-PIN 5600 MT/s PC5-44800 CL46 | KVR56U46BS8-16');
    assert(ramSkus.includes('KVR56U46BS8-16'), `Real Kingston SKU must not be evicted: ${JSON.stringify(ramSkus)}`);
    assert(!ramSkus.includes('288-PIN') && !ramSkus.includes('PC5-44800'), `Spec codes must not be extracted as SKUs: ${JSON.stringify(ramSkus)}`);
  });

  test('v1.3.0 C5: Russian inches/liters, NOT, rating:>4, 5070ti, 18/256gb, nested ReDoS, bimodal histogram', () => {
    const mon = makeItem('LG 27" 4K Monitor');
    assert(evaluateQuery(parseQuery('27 дюймов'), mon), 'Russian "27 дюймов" must match 27"');
    const kettle = makeItem('Stikla tējkanna 1,5 L');
    assert(evaluateQuery(parseQuery('1.5 л'), kettle), 'Russian "1.5 л" must match 1,5 L');
    const gpu = makeItem('ASUS GeForce RTX 5070 Ti 16GB');
    const gpuPlain = makeItem('PNY GeForce RTX 5070 12GB', { rating: 4.5 });
    assert(evaluateQuery(parseQuery('rtx 5070ti'), gpu), '5070ti must match RTX 5070 Ti');
    assert(evaluateQuery(parseQuery('rtx 5070 NOT ti'), gpuPlain), 'NOT ti allows plain 5070');
    assert(!evaluateQuery(parseQuery('rtx 5070 NOT ti'), gpu), 'NOT ti excludes 5070 Ti');
    assert(evaluateQuery(parseQuery('rating:>4'), gpuPlain), 'rating:>4 must work');
    const ip18 = makeItem('Apple iPhone 18 Pro 256GB');
    assert(!evaluateQuery(parseQuery('18/256gb'), ip18), '18/256gb must NOT falsely match iPhone 18 Pro 256GB');

    // Nested-group ReDoS must be rejected
    assert(!isSafeRegexPattern('((a+))+$'), 'Nested-group ReDoS ((a+))+ must be rejected');
    assert(!isSafeRegexPattern('(?:(a+))+'), 'Non-capturing nested ReDoS must be rejected');
    assert(!isSafeRegexPattern('((a|a)){25}'), 'Nested alternation ReDoS must be rejected');
    assert(!isSafeRegexPattern('.*.*.*.*.*x'), 'Excessive wildcard ReDoS must be rejected');

    // Bimodal histogram with >50% cheap cases still suggests cut!
    const bimodal = [
      ...Array.from({ length: 12 }, (_, i) => makeItem(`Case ${i}`, { id: `c${i}`, price: 5 + i })),
      ...Array.from({ length: 8 }, (_, i) => makeItem(`Phone ${i}`, { id: `p${i}`, price: 900 + i * 30 })),
    ];
    const bHist = buildPriceHistogram(bimodal, false);
    assert(bHist.suggestedMin != null && bHist.suggestedMin > 20 && bHist.suggestedMin < 900, `Bimodal suggestedMin failed: ${bHist.suggestedMin}`);

    // Small-n outlier clipping (n <= 20)
    const smallOutlier = [
      ...Array.from({ length: 15 }, (_, i) => makeItem(`RAM ${i}`, { id: `r${i}`, price: 100 + i * 2 })),
      makeItem('Crazy Outlier', { id: 'o1', price: 10000 }),
    ];
    const sHist = buildPriceHistogram(smallOutlier, false);
    assert(sHist.buckets.filter((b) => b.count > 0).length >= 3, 'Small-n outlier must not collapse all normal items into 1 bucket');
  });

  test('v1.3.0 Live DOM & Security: Apkalpošanas maksa, /veikals.php exclusion, /kontakti-rozete allowed, __cf_chl_* strip, safeUrl \\t bypass', () => {
    // Salidzini Apkalpošanas maksa + /kontakti-rozete slug + search-highlight <b>lietotne</b>
    const salHtml = `<!doctype html><html><body><main>
      <div class="search-stats"><div><span><b>1</b> prece</span></div></div>
      <article>
        <a class="shop" href="/veikals/neoshop.lv"><strong>neoshop.lv</strong><span class="rating-4">500</span></a>
        <a class="product" href="/click.php?itemid=555">
          <img class="main" src="https://static.salidzini.lv/img/x.webp">
          <h2><b>Lietotne</b> viedā stikla tējkanna</h2>
          <span>Tējkannas</span>
          <data>5,77 € <span title="Apkalpošanas maksa"><i></i>2,99 €</span></data>
          <div class="delivery"><i class="fa-solid fa-truck" title="Piegāde: 3.50€, bezmaksas virs 50€"></i>3d 3,50€</div>
        </a>
      </article>
    </main></body></html>`;
    const sDoc = new DOMParser().parseFromString(salHtml, 'text/html');
    assert(salidziniAdapter.detectPageType(sDoc, new URL('https://www.salidzini.lv/kontakti-rozete')) === 'results', '/kontakti-rozete search slug must NOT be disabled');
    const sParsed = salidziniAdapter.parseDocument(sDoc, 'https://www.salidzini.lv/stikla-tejkanna');
    const sit = sParsed.items[0];
    assert(sit.serviceFee === 2.99, `Expected serviceFee=2.99, got ${sit.serviceFee}`);
    assert(sit.deliveryCost === 3.5, `Expected shipping 3.50 before bezmaksas clause, got ${sit.deliveryCost}`);
    assert(sit.isUsed === false, 'Search highlight <b>Lietotne</b> must NOT mark item as used');

    // Pipeline with includeDelivery adds serviceFee + deliveryCost + live accessoryCount when OFF
    const pipeRes = applyPipeline([sit, makeItem('Etteri rūdītais stikls 9D iPhone 18', { id: 'acc1', price: 9.9 })], {
      baseQuery: 'iphone 18',
      hideAccessories: false,
      includeDeliveryInPrice: true,
      blacklistedShops: [],
    });
    assert(pipeRes.stats.accessoryCount === 1, `Live accessoryCount when OFF must be 1, got ${pipeRes.stats.accessoryCount}`);
    const pricedSit = pipeRes.items.find((x) => x.id === sit.id);
    assert(Math.abs(pricedSit._effPrice - (5.77 + 3.5 + 2.99)) < 0.01, `Effective price should include serviceFee: ${pricedSit._effPrice}`);

    // KurPirkt /veikals.php must NOT be hijacked + Noliktavā: 0 with newline + __cf_chl_* stripped
    const kpShopDoc = new DOMParser().parseFromString('<html><body><div class="main_container"><div class="precebloks"></div></div></body></html>', 'text/html');
    assert(kurpirktAdapter.detectPageType(kpShopDoc, new URL('https://www.kurpirkt.lv/veikals.php?shop=Dateks.lv')) === 'other', '/veikals.php must NOT be hijacked');

    const cleanedUrl = kurpirktAdapter.buildPageUrl(2, new URL('https://www.kurpirkt.lv/cena.php?q=iphone+18&__cf_chl_rt_tk=abc123&__cf_chl_tk=xyz'));
    assert(!cleanedUrl.includes('__cf_chl_'), `Cloudflare tokens must be stripped: ${cleanedUrl}`);

    // safeUrl blocks /\t/evil.com bypass
    assert(safeUrl('/\t/evil.com') === '', 'safeUrl must block /\\t/evil.com');
    assert(safeUrl('/\n/evil.com') === '', 'safeUrl must block /\\n/evil.com');

    // classifyResponseError distinguishes 403 challenge vs plain 429 rate-limit
    const plainDoc = new DOMParser().parseFromString('<html><body>Too Many Requests</body></html>', 'text/html');
    const c429 = classifyResponseError({ status: 429, headers: { get: () => '' } }, plainDoc);
    assert(c429.isRateLimit === true && c429.isChallenge === false, 'Plain 429 must be rate-limit, not challenge iframe');
    const c403 = classifyResponseError({ status: 403, headers: { get: () => 'challenge' } }, plainDoc);
    assert(c403.isChallenge === true, '403 with cf-mitigated must be challenge');
  });

  test('Smart query variants generation', () => {
    const v1 = generateQueryVariants('kingston 16gb ddr5');
    assert(v1.includes('kingston 16 gb ddr5'), `Expected split variant in ${JSON.stringify(v1)}`);
    const v2 = generateQueryVariants('rtx 4070');
    assert(v2.includes('rtx4070'), `Expected joined variant in ${JSON.stringify(v2)}`);
  });

  test('v1.4.0 shopNormalizer: aliases, slugs, /out.php guard & v4 shop hygiene', () => {
    assert(canonicalShop('kSenukai.lv ') === 'ksenukai.lv', 'kSenukai.lv -> ksenukai.lv');
    assert(canonicalShop('k-senukai.lv') === 'ksenukai.lv', 'k-senukai.lv -> ksenukai.lv');
    assert(canonicalShop('ksenukai.lv') === 'ksenukai.lv', 'ksenukai.lv -> ksenukai.lv');
    assert(canonicalShop('RD Electronics') === 'rdveikals.lv', 'RD Electronics -> rdveikals.lv');
    assert(canonicalShop('rde.lv') === 'rdveikals.lv', 'rde.lv -> rdveikals.lv');
    assert(canonicalShop('rdveikals.lv') === 'rdveikals.lv', 'rdveikals.lv -> rdveikals.lv');
    assert(
      canonicalShop('K Senukai', 'https://www.salidzini.lv/veikals/k-senukai.lv') === 'ksenukai.lv',
      'Salidzini /veikals/ slug must normalize to ksenukai.lv'
    );
    assert(
      canonicalShop('RD', 'https://www.kurpirkt.lv/veikals.php?shop=RD+Electronics') === 'rdveikals.lv',
      'KurPirkt ?shop= slug must normalize to rdveikals.lv'
    );
    assert(
      canonicalShop('Dateks.lv', 'https://www.kurpirkt.lv/out.php?pid=12345&shop=fake.lv') === 'dateks.lv',
      '/out.php redirect URL must be ignored in favor of shop name'
    );

    // Shop hygiene invariants
    assert(!DEFAULT_SETTINGS.blacklistedShops.includes('anete.lv'), 'Default blacklist must NOT pre-ban anete.lv');
    assert(!TRUSTED_LV_SHOPS.includes('elkor.lv'), 'TRUSTED_LV_SHOPS must exclude elkor.lv');
    assert(!TRUSTED_LV_SHOPS.includes('cenuklubs.lv'), 'TRUSTED_LV_SHOPS must exclude cenuklubs.lv');
    assert(!TRUSTED_LV_SHOPS.includes('ff.lv'), 'TRUSTED_LV_SHOPS must exclude ff.lv');
    const v4Migrated = mergeSettings({
      rulesVersion: 3,
      trustedShops: ['dateks.lv', 'elkor.lv', 'cenuklubs.lv', '1a.lv', '220.lv', 'ksenukai.lv'],
    });
    assert(
      v4Migrated.trustedShops.includes('dateks.lv') &&
        !v4Migrated.trustedShops.includes('elkor.lv') &&
        !v4Migrated.trustedShops.includes('1a.lv') &&
        !v4Migrated.trustedShops.includes('220.lv'),
      `v4 migration must clean dead/marketplace shops from trustedShops, got ${JSON.stringify(v4Migrated.trustedShops)}`
    );
  });

  test('v1.4.0 ptacMatcher & PTAC_SNAPSHOT: domain, Reģ.nr. & 90-day freshness decay', () => {
    assert(/^\d{4}-\d{2}-\d{2}$/.test(PTAC_SNAPSHOT.snapshotDate), `Invalid snapshotDate: ${PTAC_SNAPSHOT.snapshotDate}`);
    const snapTs = Date.parse(`${PTAC_SNAPSHOT.snapshotDate}T00:00:00Z`);
    const freshNow = snapTs + 10 * 86400000;
    const staleNow = snapTs + 95 * 86400000;

    // Level 1b: Suspicious domain match
    const susp = matchPtacShop('maxtrade.lv', '', null, freshNow);
    assert(susp && susp.kind === 'suspicious' && susp.isStaleSnapshot === false, 'maxtrade.lv should match suspicious list freshly');
    assert(susp.badgeLabel === 'Уведомление PTAC', `Unexpected badgeLabel: ${susp.badgeLabel}`);

    // Level 1a: Direct blacklist domain match
    const blDom = matchPtacShop('vienmer.lv', '', null, freshNow);
    assert(blDom && blDom.kind === 'blacklist' && blDom.regNr === '40103535607', 'vienmer.lv should match blacklistByDomain');

    // Level 2: Legal entity Reģ.nr. match
    const blReg = matchPtacShop('unknown-shop.lv', '', '40003044399', freshNow);
    assert(blReg && blReg.kind === 'blacklist' && blReg.badgeLabel === 'Реестр PTAC', 'Reģ.nr. 40003044399 must match Melnais saraksts');
    assert(/HEMAT/i.test(blReg.legalName || ''), `Expected HEMAT legalName, got ${blReg.legalName}`);

    // 90-day staleness decay
    const staleMatch = matchPtacShop('maxtrade.lv', '', null, staleNow);
    assert(staleMatch && staleMatch.isStaleSnapshot === true, 'Snapshot > 90 days old must set isStaleSnapshot=true');
    assert(/90 дней/.test(staleMatch.summaryRu), 'Stale summaryRu should include 90-day warning');

    // Clean shop returns null
    assert(matchPtacShop('dateks.lv', '', '40003999123', freshNow) === null, 'Clean shop must return null');
  });

  test('v1.4.0 extractShopLegalInfo: extracts SIA + Reģ.nr., rejects IBAN/phone/postal/reviews', () => {
    const html = `<!doctype html><html><body>
      <main>
        <h1>Veikals DemoShop.lv</h1>
        <div class="shop-info">
          <p>Uzņēmums: SIA "Demo Electronics LV"</p>
          <p>Adrese: Brīvības iela 10, Rīga, LV-1010</p>
          <p>Tālr.: +371 29123456</p>
          <p>Konts: LV80HABA0551040003044399</p>
          <p>Reģistrācijas Nr.: 40103987654</p>
        </div>
        <div id="reviews" class="shop-reviews">
          <p>Atsauksme: piesargieties, SIA "Fake Review" Reģ.nr. 40003044399!</p>
        </div>
      </main>
    </body></html>`;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const info = extractShopLegalInfo(doc);
    assert(info.regNr === '40103987654', `Expected 40103987654, got ${info.regNr}`);
    assert(info.legalName && info.legalName.includes('Demo Electronics LV'), `Unexpected legalName: ${info.legalName}`);

    // Page where ONLY IBAN / phone / postal / review-section regNr appear must return null regNr!
    const decoyHtml = `<!doctype html><html><body>
      <div class="shop-info">
        <p>Adrese: LV-1010</p>
        <p>Tel: +371 40003044399</p>
        <p>IBAN: LV80HABA0551012345678</p>
      </div>
      <section class="comments"><p>Reģ.nr. 40003044399</p></section>
      <section class="atsauksmes"><p>Reģ.nr. 50003582081</p></section>
    </body></html>`;
    const decoyDoc = new DOMParser().parseFromString(decoyHtml, 'text/html');
    const decoyInfo = extractShopLegalInfo(decoyDoc);
    assert(decoyInfo.regNr === null, `Decoy IBAN/phone/comments must NOT extract regNr, got ${decoyInfo.regNr}`);
  });

  test('v1.4.0 Honest Pricing, freeShippingThreshold, pickupFee, parseDaysRange, PVN 0%, nativeUnitPrice & Bayesian rating', () => {
    // parseShippingDetails threshold + deliveryCost
    const ship = parseShippingDetails('Piegāde: 3.50€, bezmaksas virs 50€');
    assert(ship.deliveryCost === 3.5 && ship.freeShippingThreshold === 50, `Unexpected shipping parse: ${JSON.stringify(ship)}`);

    // getEffectivePrice zeroes courier delivery when price >= freeShippingThreshold
    const overThresh = makeItem('RAM 60€', { price: 60, deliveryCost: 3.5, freeShippingThreshold: 50 });
    const underThresh = makeItem('RAM 30€', { price: 30, deliveryCost: 3.5, freeShippingThreshold: 50 });
    assert(getEffectivePrice(overThresh, true, 'courier') === 60, 'Price >= 50€ threshold must zero courier shipping');
    assert(getEffectivePrice(underThresh, true, 'courier') === 33.5, 'Price < 50€ threshold must add 3.50€ shipping');

    // pickupFee 0 vs null (unknown)
    const pickupFree = makeItem('Pickup Free', { price: 100, pickupAvailable: true, pickupFee: 0 });
    const pickupUnk = makeItem('Pickup Unknown', { price: 100, pickupAvailable: true, pickupFee: null });
    assert(isDeliveryCostUnknown(pickupFree, true, 'pickup') === false, 'pickupFee=0 must NOT be unknown');
    assert(isDeliveryCostUnknown(pickupUnk, true, 'pickup') === true, 'pickupFee=null MUST be unknown');

    // parseDaysRange
    const dRange = parseDaysRange('1-3d 3,50€');
    assert(dRange.min === 1 && dRange.max === 3, `Expected 1-3d, got ${JSON.stringify(dRange)}`);
    const dToday = parseDaysRange('Saņemšana šodien');
    assert(dToday.min === 0 && dToday.max === 0, `Expected šodien=0..0, got ${JSON.stringify(dToday)}`);
    const dTomorrow = parseDaysRange('Piegāde rīt');
    assert(dTomorrow.min === 1 && dTomorrow.max === 1, `Expected rīt=1..1, got ${JSON.stringify(dTomorrow)}`);

    // Salidzini parser: PVN 0%, nativeUnitPrice (€/kg), .fa-shop pickup, freeShippingThreshold
    const salHtml = `<!doctype html><html><body><main>
      <div class="search-stats"><div><span><b>1</b> prece</span></div></div>
      <article>
        <a class="shop" href="/veikals/dateks.lv"><strong>dateks.lv</strong><span class="rating-48">3.0K</span></a>
        <a class="product" href="/click.php?itemid=88801">
          <img class="main" src="https://static.salidzini.lv/img/coffee.webp">
          <h2>Lavazza Oro 1kg</h2>
          <span>Kafija</span>
          <data>12,50 € <span>PVN 0%</span> <span class="unit-price">12,50 €/kg</span></data>
          <div class="delivery">
            <i class="fa-solid fa-truck" title="Piegāde: 3.50€, bezmaksas virs 50€"></i>1-3d 3,50€
            <i class="fa-solid fa-shop" title="Saņemšana veikalā: 1d 0€"></i>1d 0€
            <i class="fa-solid fa-box" title="Noliktavā: 10+"></i>10+
          </div>
        </a>
      </article>
    </main></body></html>`;
    const sDoc = new DOMParser().parseFromString(salHtml, 'text/html');
    const parsed = salidziniAdapter.parseDocument(sDoc, 'https://www.salidzini.lv/lavazza');
    const it = parsed.items[0];
    assert(it.price === 12.5, `Expected 12.5, got ${it.price}`);
    assert(it.isVatZero === true, 'PVN 0% must set isVatZero=true');
    assert(it.nativeUnitPrice && it.nativeUnitPrice.unit === 'kg' && it.nativeUnitPrice.value === 12.5, `nativeUnitPrice failed: ${JSON.stringify(it.nativeUnitPrice)}`);
    assert(it.pickupAvailable === true && it.pickupFee === 0, `Pickup parse failed: avail=${it.pickupAvailable} fee=${it.pickupFee}`);
    assert(it.freeShippingThreshold === 50 && it.deliveryDaysMin === 1 && it.deliveryDaysMax === 3, 'Threshold & days range failed');

    // Unknown delivery tie-breaking: known 100€+0€ ranks BEFORE unknown 100€+?€
    const knownZero = makeItem('Item Known', { id: 'kz', price: 100, deliveryCost: 0 });
    const unknownDeliv = makeItem('Item Unknown', { id: 'uk', price: 100, deliveryCost: null });
    const tieRes = applyPipeline([unknownDeliv, knownZero], {
      includeDeliveryInPrice: true,
      sortBy: 'price_asc',
      blacklistedShops: [],
    });
    assert(tieRes.items[0].id === 'kz' && tieRes.items[0]._hasUnknownDelivery === false, 'Known 0€ shipping must rank before unknown ?€ on tie');
    assert(tieRes.items[1].id === 'uk' && tieRes.items[1]._hasUnknownDelivery === true, 'Unknown delivery item must set _hasUnknownDelivery=true');

    // Bayesian rating: 4.8★ (3000) > 5.0★ (2)
    const bayHigh = computeBayesianRating(4.8, '3.0K');
    const bayLow = computeBayesianRating(5.0, '2');
    assert(bayHigh > bayLow, `Bayesian 4.8★(3000)=${bayHigh.toFixed(3)} must outrank 5.0★(2)=${bayLow.toFixed(3)}`);
  });

  test('v1.4.0 New query operators (-pvn0, pvn0:no, pickup:yes, days<=2) & extractUpstreamQuery stripping', () => {
    const vatItem = makeItem('SSD 1TB PVN0', { isVatZero: true, pickupAvailable: false, deliveryDaysMax: 5 });
    const goodItem = makeItem('SSD 1TB Normal', { isVatZero: false, pickupAvailable: true, deliveryDaysMax: 2 });
    const noDaysItem = makeItem('SSD 1TB Unknown Days', { isVatZero: false, pickupAvailable: false, deliveryDaysMax: null });

    assert(!evaluateQuery(parseQuery('-pvn0'), vatItem), '-pvn0 must exclude PVN 0% item');
    assert(evaluateQuery(parseQuery('-pvn0'), goodItem), '-pvn0 must keep standard VAT item');
    assert(!evaluateQuery(parseQuery('pvn0:no'), vatItem), 'pvn0:no must exclude PVN 0% item');
    assert(evaluateQuery(parseQuery('pvn0:yes'), vatItem), 'pvn0:yes must match PVN 0% item');
    assert(evaluateQuery(parseQuery('pickup:yes'), goodItem), 'pickup:yes must match pickupAvailable=true');
    assert(!evaluateQuery(parseQuery('pickup:yes'), vatItem), 'pickup:yes must exclude pickupAvailable=false');
    assert(evaluateQuery(parseQuery('days<=2'), goodItem), 'days<=2 must match deliveryDaysMax=2');
    assert(!evaluateQuery(parseQuery('days<=2'), vatItem), 'days<=2 must exclude deliveryDaysMax=5');
    assert(!evaluateQuery(parseQuery('days<=2'), noDaysItem), 'days<=2 must exclude unknown deliveryDaysMax');

    const upstream = extractUpstreamQuery('ssd 1tb -pvn0 pvn0:no pickup:yes days<=2');
    assert(upstream === 'ssd 1tb', `All v1.4 operators must strip from upstream query, got "${upstream}"`);
  });

  test('v1.4.0 parseRetryAfterMs, StagingBuffer Zero-CLS FSM & parseWithFallback (JSON-LD, Microdata, Canary)', () => {
    // parseRetryAfterMs
    assert(parseRetryAfterMs('15') === 15000, '15s -> 15000ms');
    assert(parseRetryAfterMs('0') === 1000, 'Clamped min 1000ms');
    assert(parseRetryAfterMs('9999') === 120000, 'Clamped max 120000ms');
    assert(parseRetryAfterMs('not-a-date') === null, 'Garbage returns null');
    const futureDate = new Date(Date.now() + 25000).toUTCString();
    const parsedDateMs = parseRetryAfterMs(futureDate);
    assert(parsedDateMs != null && parsedDateMs >= 15000 && parsedDateMs <= 30000, `HTTP-date parse failed: ${parsedDateMs}`);

    // StagingBuffer Zero-CLS FSM
    const buf = new StagingBuffer({ committedCount: 2 });
    const committed = [makeItem('Item A', { id: 'a', price: 200 }), makeItem('Item B', { id: 'b', price: 250 })];
    const cheaper = [makeItem('Item Cheap', { id: 'c', price: 150 })];
    assert(
      buf.shouldAutoMerge({ incomingItems: cheaper, committedItems: committed, sortBy: 'price_asc', scrollY: 300, zoomOpen: false, pageNum: 3 }) === false,
      'Must NOT auto-merge when scrollY > 140'
    );
    assert(
      buf.shouldAutoMerge({ incomingItems: cheaper, committedItems: committed, sortBy: 'price_asc', scrollY: 0, zoomOpen: true, pageNum: 1 }) === false,
      'Must NOT auto-merge when hover-zoom/lightbox is open'
    );
    buf.markInteraction();
    assert(
      buf.shouldAutoMerge({ incomingItems: cheaper, committedItems: committed, sortBy: 'price_asc', scrollY: 0, zoomOpen: false, pageNum: 1 }) === false,
      'Must NOT auto-merge immediately after user interaction'
    );
    assert(buf.stage(cheaper, 'primary') === 1 && buf.stage(cheaper, 'primary') === 0, 'stage() must deduplicate by id');
    const sum = buf.getSummary(200);
    assert(sum.count === 1 && sum.cheaperBy === 50, `Expected count=1 cheaperBy=50, got ${JSON.stringify(sum)}`);
    const flushed = buf.flush();
    assert(flushed.length === 1 && buf.state === 'IDLE' && buf.getSummary(200).count === 0, 'flush() must return items and reset buffer');

    // parseWithFallback — Tier 2 JSON-LD
    const jsonLdHtml = `<!doctype html><html><body>
      <form id="search_form"><input id="q" value="monitor"></form>
      <div>299,00 € 310,00 € 320,00 € 330,00 € 340,00 €</div>
      <script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'ItemList',
        itemListElement: [
          { '@type': 'Product', name: 'LG UltraGear 27"', offers: { '@type': 'Offer', price: '299.00', url: '/p/1', seller: { name: 'dateks.lv' } } },
        ],
      })}</script>
    </body></html>`;
    const ldRes = parseWithFallback(salidziniAdapter, new DOMParser().parseFromString(jsonLdHtml, 'text/html'), 'https://www.salidzini.lv/cena?q=monitor');
    assert(ldRes.parserTier === 'jsonld' && ldRes.canaryTriggered === false && ldRes.items.length === 1, `JSON-LD fallback failed: ${ldRes.parserTier}`);

    // parseWithFallback — Tier 3 Schema.org Microdata
    const microHtml = `<!doctype html><html><body>
      <form id="search_form"><input id="q" value="keyboard"></form>
      <div>89,00 € 95,00 € 99,00 € 105,00 € 110,00 €</div>
      <div itemscope itemtype="https://schema.org/Product">
        <span itemprop="name">Keychron K2 Pro</span>
        <div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
          <span itemprop="price" content="89.00">89,00 €</span>
          <span itemprop="seller">dateks.lv</span>
          <a itemprop="url" href="/p/k2">Buy</a>
        </div>
      </div>
    </body></html>`;
    const microRes = parseWithFallback(salidziniAdapter, new DOMParser().parseFromString(microHtml, 'text/html'), 'https://www.salidzini.lv/cena?q=keyboard');
    assert(microRes.parserTier === 'microdata' && microRes.canaryTriggered === false && microRes.items.length === 1, `Microdata fallback failed: ${microRes.parserTier}`);

    // parseWithFallback — Fail-Open Canary when layout completely changes
    const brokenHtml = `<!doctype html><html><body>
      <form id="search_form"><input id="q" value="laptop"></form>
      <p>999,00 € · 1099,00 € · 1199,00 € · 1299,00 € · 1399,00 €</p>
    </body></html>`;
    const canaryRes = parseWithFallback(salidziniAdapter, new DOMParser().parseFromString(brokenHtml, 'text/html'), 'https://www.salidzini.lv/cena?q=laptop');
    assert(canaryRes.parserTier === 'canary_fail_open' && canaryRes.canaryTriggered === true, `Canary should trigger fail-open, got ${canaryRes.parserTier}`);
  });

  test('v1.4.0 Audit regression guards: KurPirkt onlyPickup isolation, pinnedItem honest-price fields & clearHostCooldown', () => {
    // P0-2: KurPirkt has supportsPickup=false, so cross-site onlyPickup=true must NOT wipe KurPirkt results
    assert(salidziniAdapter.supportsPickup === true && kurpirktAdapter.supportsPickup === false, 'Adapters must declare supportsPickup capability');
    const kpItems = [makeItem('KurPirkt Phone', { id: 'kp1', source: 'kurpirkt', price: 499, pickupAvailable: false, deliveryCost: 3.5 })];
    const kpPipe = applyPipeline(kpItems, {
      siteSupportsPickup: false,
      onlyPickup: true,
      deliveryMode: 'pickup',
      includeDeliveryInPrice: true,
      blacklistedShops: [],
    });
    assert(kpPipe.items.length === 1 && kpPipe.items[0]._effPrice === 502.5, `KurPirkt must ignore cross-site onlyPickup & pickup deliveryMode: len=${kpPipe.items.length}`);

    // P1-1: sanitizePinnedItems preserves freeShippingThreshold, pickupAvailable, pickupFee
    const mig = mergeSettings({
      pinnedItems: [
        {
          id: 'pin1',
          title: 'Test SSD',
          shop: 'dateks.lv',
          price: 249,
          deliveryCost: 3.5,
          serviceFee: 2.99,
          freeShippingThreshold: 50,
          pickupAvailable: true,
          pickupFee: 0,
        },
      ],
    });
    const p0 = mig.pinnedItems[0];
    assert(
      p0.freeShippingThreshold === 50 && p0.pickupAvailable === true && p0.pickupFee === 0,
      `Pinned item dropped honest-price fields: ${JSON.stringify(p0)}`
    );
    assert(getEffectivePrice(p0, true, 'courier') === 251.99, 'Pinned courier threshold should zero shipping while keeping serviceFee');
    assert(getEffectivePrice(p0, true, 'pickup') === 251.99, 'Pinned pickup fee 0 should zero shipping while keeping serviceFee');

    // P0-1: clearHostCooldown resets host cooldown immediately
    clearHostCooldown('www.salidzini.lv');
    assert(getGateStatus('www.salidzini.lv').cooldownUntilTs === 0, 'clearHostCooldown must zero cooldownUntilTs');
  });

  test('v1.5.0 stemmer: UTS #39 repairMixedScript, pre-diacritic LV/RU stemming & PROTECTED_BRAND_SET', () => {
    // UTS #39 mixed-script homoglyph repair (Cyrillic а/Т/В inside Latin & Latin e inside Cyrillic)
    assert(repairMixedScript('S\u0430msung R\u0422X 4070') === 'Samsung RTX 4070', 'Cyrillic homoglyphs in Latin should normalize to Latin');
    assert(repairMixedScript('SM-S921\u0412') === 'SM-S921B', 'Mixed alphanumeric SKU with Cyrillic B must repair to Latin B');
    assert(repairMixedScript('\u0447e\u0445\u043e\u043b') === '\u0447\u0435\u0445\u043e\u043b', 'Latin e inside Cyrillic чехол must repair to Cyrillic е');

    // Pre-diacritic Latvian palatalization & inflection stemming
    const stV1 = latvianStem('viedtālrunis');
    const stV2 = latvianStem('viedtālruņa');
    const stV3 = latvianStem('viedtālruņi');
    assert(stV1 === stV2 && stV2 === stV3 && stV1 === 'viedtalrun', `LV viedtālrunis stems diverged: ${stV1}/${stV2}/${stV3}`);

    assert(latvianStem('kabelis') === latvianStem('kabeļi'), `kabelis/kabeļi must share stem: ${latvianStem('kabelis')} vs ${latvianStem('kabeļi')}`);
    assert(latvianStem('vāciņš') === latvianStem('vāciņi'), `vāciņš/vāciņi must share stem: ${latvianStem('vāciņš')} vs ${latvianStem('vāciņi')}`);
    assert(latvianStem('austiņas') === latvianStem('austiņām'), `austiņas/austiņām must share stem: ${latvianStem('austiņas')} vs ${latvianStem('austiņām')}`);
    assert(latvianStem('latvietis') === latvianStem('latvieši'), `latvietis/latvieši must share stem: ${latvianStem('latvietis')} vs ${latvianStem('latvieši')}`);

    // Russian Snowball RV stemming
    assert(russianStem('наушники') === russianStem('наушников'), `наушники/наушников must share stem: ${russianStem('наушники')} vs ${russianStem('наушников')}`);
    assert(russianStem('чайники') === russianStem('чайников'), `чайники/чайников must share stem: ${russianStem('чайники')} vs ${russianStem('чайников')}`);
    assert(russianStem('видеокарты') === russianStem('видеокарт'), `видеокарты/видеокарт must share stem: ${russianStem('видеокарты')} vs ${russianStem('видеокарт')}`);

    // Protected brand guard
    assert(PROTECTED_BRAND_SET.has('apple') && PROTECTED_BRAND_SET.has('canon') && PROTECTED_BRAND_SET.has('canyon'), 'PROTECTED_BRAND_SET missing expected brands');
    assert(latvianStem('samsung') === 'samsung' && stemToken('Kingston') === 'kingston', 'Protected brands must never be stemmed');
  });

  test('v1.5.0 isOsaLe1 & queryParser fuzzy/stem guards (samsnug->samsung, canon!=canyon, rtx4070!=4080, -negated & "phrases" strict)', () => {
    assert(isOsaLe1('samsnug', 'samsung') === true, 'Adjacent transposition samsnug->samsung must be OSA <= 1');
    assert(isOsaLe1('kingston', 'kingstoen') === true, 'Single insertion must be OSA <= 1');
    assert(isOsaLe1('samsung', 'samxxxx') === false, 'Distance > 1 must fail OSA <= 1');
    assert(isFuzzySafePair('samsnug', 'samsung') === true, 'samsnug->samsung should be fuzzy-safe');
    assert(isFuzzySafePair('canon', 'canyon') === false, 'Protected brand pair canon/canyon must NOT fuzzy-match');
    assert(isFuzzySafePair('rtx4070', 'rtx4080') === false, 'Digit-bearing model tokens must NOT fuzzy-match');

    const samsungItem = makeItem('Samsung Galaxy S25 256GB viedtālrunis');
    const canyonItem = makeItem('Canyon CNE-CWC5 Webcam 1080p');
    const gpu4080 = makeItem('ASUS GeForce RTX 4080 16GB OC');
    const ruHeadphones = makeItem('Беспроводные наушники Sony WH-1000XM5');

    assert(evaluateQuery(parseQuery('samsnug'), samsungItem) === true, 'Typo samsnug should match Samsung');
    assert(evaluateQuery(parseQuery('canon'), canyonItem) === false, 'canon must NOT fuzzy-match Canyon');
    assert(evaluateQuery(parseQuery('rtx4070'), gpu4080) === false, 'rtx4070 must NOT fuzzy-match RTX 4080');
    assert(evaluateQuery(parseQuery('viedtālruņi'), samsungItem) === true, 'LV plural viedtālruņi must match viedtālrunis via stem');
    assert(evaluateQuery(parseQuery('наушников'), ruHeadphones) === true, 'RU genitive наушников must match наушники via stem');

    // -negated and "phrases" must NEVER fuzzy-match or stem
    assert(evaluateQuery(parseQuery('-samsnug'), samsungItem) === true, 'Negated typo -samsnug must NOT exclude Samsung');
    assert(evaluateQuery(parseQuery('"samsnug"'), samsungItem) === false, 'Quoted "samsnug" must NOT fuzzy-match Samsung');
    assert(evaluateQuery(parseQuery('"наушников"'), ruHeadphones) === false, 'Quoted "наушников" must NOT stem-match наушники');
  });

  test('v1.5.0 Upgraded extractSkus: spaced Apple, numeric slash, Logitech/Bosch/Lenovo/HP & spec rejection', () => {
    assert(extractSkus('Apple AirPods Pro 3 (MFHP 4 ZM/A)').includes('MFHP4ZM/A'), 'Spaced Apple SKU MFHP 4 ZM/A -> MFHP4ZM/A');
    assert(extractSkus('Apple MacBook Air MC2L4HX/A 16GB').includes('MC2L4HX/A'), 'Early-digit Apple SKU MC2L4HX/A');

    const ram16 = extractSkus('Kingston ValueRAM 16GB DDR4 KVR32N22S8/16');
    const ram32 = extractSkus('Kingston ValueRAM 32GB DDR4 KVR32N22S8/32');
    assert(ram16.includes('KVR32N22S8/16') && !ram16.includes('KVR32N22S8/32'), `Numeric slash SKU /16 failed: ${JSON.stringify(ram16)}`);
    assert(ram32.includes('KVR32N22S8/32') && ram16[0] !== ram32[0], `Numeric slash SKU /32 must differ from /16: ${JSON.stringify(ram32)}`);

    assert(extractSkus('Philips Airfryer Essential HD9252/90').includes('HD9252/90'), 'Philips slash SKU HD9252/90');
    assert(extractSkus('Logitech G Pro Wireless 910-005694').includes('910-005694'), 'Logitech SKU 910-005694');
    assert(extractSkus('Bosch GSR 18V-50 06019G8002').includes('06019G8002'), 'Bosch SKU 06019G8002');
    assert(extractSkus('Lenovo LOQ 15IRH8 82XV006VPB').includes('82XV006VPB'), 'Lenovo 10-char MTM 82XV006VPB');
    assert(extractSkus('HP ProBook 450 G10 7N4W2EA#ABB').includes('7N4W2EA#ABB'), 'HP #ABB SKU 7N4W2EA#ABB');

    const rejected = extractSkus('GeForce RTX 4070 192-BIT PCI-E4.0 WI-FI6E');
    assert(rejected.length === 0, `Spec codes 192-BIT/PCI-E4.0/WI-FI6E must be rejected, got ${JSON.stringify(rejected)}`);
  });

  test('v1.5.0 specExtractor: 10 profiles, 6 anti-traps, €/unit normalization & nativeUnitPrice', () => {
    // Anti-trap 1: Enclosure "up to 4TB" must NOT extract storageGb or €/TB
    const enc = makeItem('Ugreen M.2 NVMe SSD Enclosure up to 4TB USB-C', { price: 24.9 });
    const encSp = extractSpecs(enc);
    assert(encSp.storageGb == null && computeUnitPrice(enc, encSp) === null, `Enclosure trap failed: ${JSON.stringify(encSp)}`);

    // Anti-trap 2: HDD ignores 256MB Cache & SATA 6Gb/s
    const hdd = makeItem('Seagate IronWolf 4TB 256MB Cache SATA 6Gb/s 5400RPM', { price: 112 });
    const hddSp = extractSpecs(hdd);
    const hddUp = computeUnitPrice(hdd, hddSp);
    assert(hddSp.profile === 'storage' && hddSp.storageKind === 'hdd' && hddSp.storageGb === 4000, `HDD parse failed: ${JSON.stringify(hddSp)}`);
    assert(hddUp && hddUp.unit === 'TB' && hddUp.value === 28, `HDD €/TB failed: ${JSON.stringify(hddUp)}`);

    // Anti-trap 3: NVMe SSD ignores 7450MB/s & 1200TBW
    const ssd = makeItem('Samsung 990 PRO 2TB NVMe M.2 7450MB/s 1200TBW', { price: 160 });
    const ssdSp = extractSpecs(ssd);
    const ssdUp = computeUnitPrice(ssd, ssdSp);
    assert(ssdSp.profile === 'storage' && ssdSp.storageGb === 2000 && ssdSp.interfaceType === 'NVMe', `SSD parse failed: ${JSON.stringify(ssdSp)}`);
    assert(ssdUp && ssdUp.unit === 'TB' && ssdUp.value === 80, `SSD €/TB failed: ${JSON.stringify(ssdUp)}`);

    // Anti-trap 4: Composite device (laptop) must NEVER compute €/GB unitPrice
    const lap = makeItem('Lenovo IdeaPad Slim 5 16GB / 512GB SSD 15.6"', { price: 699 });
    const lapSp = extractSpecs(lap);
    assert(lapSp.profile === 'composite' && lapSp.ramGb === 16 && lapSp.storageGb === 512, `Composite parse failed: ${JSON.stringify(lapSp)}`);
    assert(computeUnitPrice(lap, lapSp) === null, 'Composite device must return unitPrice: null');

    // Anti-trap 5: RAM kit total 32GB (2x16GB) -> 32, NOT 64
    const ram = makeItem('Kingston FURY Beast 32GB (2x16GB) DDR5 6000MHz CL30', { price: 128 });
    const ramSp = extractSpecs(ram);
    const ramUp = computeUnitPrice(ram, ramSp);
    assert(ramSp.profile === 'ram' && ramSp.ramGb === 32 && ramSp.kitCount === 2 && ramSp.ddr === 'DDR5' && ramSp.speedMhz === 6000 && ramSp.cl === 30, `RAM parse failed: ${JSON.stringify(ramSp)}`);
    assert(ramUp && ramUp.unit === 'GB' && ramUp.value === 4, `RAM €/GB failed: ${JSON.stringify(ramUp)}`);

    // Anti-trap 6: FMCG multipack 3L (2x1.5L) -> 3.0L, NOT 6.0L
    const fmcg = makeItem('Ariel Color Gel 3L (2x1.5L)', { price: 15 });
    const fmcgSp = extractSpecs(fmcg);
    const fmcgUp = computeUnitPrice(fmcg, fmcgSp);
    assert(fmcgSp.profile === 'fmcg' && fmcgSp.volumeL === 3, `FMCG parse failed: ${JSON.stringify(fmcgSp)}`);
    assert(fmcgUp && fmcgUp.unit === 'L' && fmcgUp.value === 5, `FMCG €/L failed: ${JSON.stringify(fmcgUp)}`);

    // Additional profiles: GPU, CPU, Display, PSU, Battery + nativeUnitPrice pass-through
    const gpuSp = extractSpecs(makeItem('ASUS GeForce RTX 4070 Ti 12GB OC', { price: 820 }));
    assert(gpuSp.profile === 'gpu' && gpuSp.vramGb === 12 && gpuSp.oc === true, `GPU profile failed: ${JSON.stringify(gpuSp)}`);

    const cpuSp = extractSpecs(makeItem('AMD Ryzen 7 7800X3D 8-Core Box', { price: 389 }));
    assert(cpuSp.profile === 'cpu' && cpuSp.cores === 8 && cpuSp.packaging === 'box', `CPU profile failed: ${JSON.stringify(cpuSp)}`);

    const dispSp = extractSpecs(makeItem('LG UltraGear 27" 144Hz IPS QHD Monitor', { price: 249 }));
    assert(dispSp.profile === 'display' && dispSp.diagonalInch === 27 && dispSp.refreshHz === 144 && dispSp.panelType === 'IPS' && dispSp.resTier === 'QHD', `Display profile failed: ${JSON.stringify(dispSp)}`);

    const psu = makeItem('Corsair RM850x 850W 80+ Gold PSU', { price: 136 });
    const psuSp = extractSpecs(psu);
    const psuUp = computeUnitPrice(psu, psuSp);
    assert(psuSp.profile === 'psu' && psuSp.watts === 850 && psuUp && psuUp.unit === '100W' && psuUp.value === 16, `PSU profile failed: ${JSON.stringify({ psuSp, psuUp })}`);

    const bat = makeItem('Anker Power Bank 20000mAh USB-C', { price: 37 });
    const batSp = extractSpecs(bat);
    const batUp = computeUnitPrice(bat, batSp);
    assert(batSp.profile === 'battery' && batSp.wh === 74 && batUp && batUp.unit === '10Wh' && batUp.value === 5, `Battery profile failed: ${JSON.stringify({ batSp, batUp })}`);

    const nativeItem = makeItem('Lavazza Oro 1kg', { price: 12.5, nativeUnitPrice: { value: 12.5, unit: 'kg', raw: '12,50 €/kg' } });
    const nativeUp = computeUnitPrice(nativeItem, extractSpecs(nativeItem));
    assert(nativeUp && nativeUp.source === 'native' && nativeUp.value === 12.5 && nativeUp.unit === 'kg', `nativeUnitPrice failed: ${JSON.stringify(nativeUp)}`);
  });

  test('v1.5.0 Baymard cross-filtering buildFacetGroups & matchesSelectedFacets (OR within, AND across, own-group exclusion)', () => {
    const rawList = [
      makeItem('Kingston 16GB DDR4 3200MHz CL16', { id: 'f1', price: 45 }),
      makeItem('Kingston 32GB DDR4 3200MHz CL16', { id: 'f2', price: 79 }),
      makeItem('Kingston 16GB DDR5 5600MHz CL36', { id: 'f3', price: 65 }),
      makeItem('Kingston 32GB DDR5 6000MHz CL30', { id: 'f4', price: 119 }),
      makeItem('Corsair 32GB DDR5 6000MHz CL36', { id: 'f5', price: 125 }),
    ];
    for (const it of rawList) it._specs = extractSpecs(it);

    // OR within group (16GB | 32GB matches all 5)
    const orSel = { ram: new Set(['16GB', '32GB']) };
    assert(rawList.filter((it) => matchesSelectedFacets(it, orSel)).length === 5, 'OR within group should match both 16GB and 32GB');

    // AND across groups (DDR5 AND 32GB -> 2 items)
    const andSel = { ddr: new Set(['DDR5']), ram: new Set(['32GB']) };
    const andMatches = rawList.filter((it) => matchesSelectedFacets(it, andSel));
    assert(andMatches.length === 2 && andMatches.every((it) => it._specs.ddr === 'DDR5' && it._specs.ramGb === 32), `AND across groups failed: len=${andMatches.length}`);

    // Own-group exclusion: with ddr=DDR5 active, ddr group STILL reports DDR4 count=2 while ram group counts reflect DDR5 only (16GB=1, 32GB=2)
    const groups = buildFacetGroups(rawList, { ddr: new Set(['DDR5']) });
    const ddrGroup = groups.find((g) => g.key === 'ddr');
    const ramGroup = groups.find((g) => g.key === 'ram');
    assert(ddrGroup && ramGroup, `Expected ddr and ram facet groups, got ${JSON.stringify(groups.map((g) => g.key))}`);
    const ddr4Opt = ddrGroup.options.find((o) => o.value === 'DDR4');
    const ddr5Opt = ddrGroup.options.find((o) => o.value === 'DDR5');
    assert(ddr4Opt && ddr4Opt.count === 2 && ddr4Opt.selected === false, `Own-group exclusion failed for DDR4: ${JSON.stringify(ddr4Opt)}`);
    assert(ddr5Opt && ddr5Opt.count === 3 && ddr5Opt.selected === true, `DDR5 option failed: ${JSON.stringify(ddr5Opt)}`);
    const ram16Opt = ramGroup.options.find((o) => o.value === '16GB');
    const ram32Opt = ramGroup.options.find((o) => o.value === '32GB');
    assert(ram16Opt?.count === 1 && ram32Opt?.count === 2, `Cross-filtered RAM counts wrong: 16GB=${ram16Opt?.count}, 32GB=${ram32Opt?.count}`);
  });

  test('v1.5.0 entityResolver: normalizeSku (entity vs history), 12-row checkVariantVeto & groupItemsByModel', () => {
    // Two-level SKU normalization
    const apEu1 = normalizeSku('MTP03PX/A', 'composite');
    const apEu2 = normalizeSku('MTP03HX/A', 'composite');
    const apUs = normalizeSku('MTP03LL/A', 'composite');
    const mbEu1 = normalizeSku('MRX33HX/A', 'laptop');
    const mbEu2 = normalizeSku('MRX33ZD/A', 'laptop');
    assert(apEu1.entitySkuKey === 'MTP03' && apEu1.entitySkuKey === apEu2.entitySkuKey, 'Apple EU iPhone SKUs should fold to base entitySkuKey');
    assert(apUs.entitySkuKey === 'MTP03LL/A' && apUs.historySkuKey === 'MTP03LL/A', 'Apple LL/A must NEVER fold into EU');
    assert(mbEu1.entitySkuKey === 'MRX33HX/A' && mbEu1.entitySkuKey !== mbEu2.entitySkuKey, 'Apple MacBook EU regions must NOT fold (KB layout)');

    const samG = normalizeSku('SM-S921BZKGEUE');
    const samD = normalizeSku('SM-S921BZKDEUE');
    assert(samG.entitySkuKey === 'SM-S921BZKG' && samG.historySkuKey === 'SM-S921B*G', `Samsung S921G norm failed: ${JSON.stringify(samG)}`);
    assert(samD.entitySkuKey === 'SM-S921BZKD' && samG.entitySkuKey !== samD.entitySkuKey && samG.historySkuKey !== samD.historySkuKey, 'Samsung storage letters G vs D must stay distinct');

    const ssdNoHs = normalizeSku('MZ-V9P2T0BW');
    const ssdHs = normalizeSku('MZ-V9P2T0CW');
    assert(ssdNoHs.entitySkuKey === 'MZ-V9P2T0B' && ssdHs.entitySkuKey === 'MZ-V9P2T0C', 'Samsung SSD B vs C heatsink variants must stay distinct');

    const furyB = normalizeSku('KF560C36BBE-16');
    const furyW = normalizeSku('KF560C36BWE-16');
    assert(furyB.entitySkuKey !== furyW.entitySkuKey && furyB.historySkuKey === furyW.historySkuKey, 'Kingston FURY B/W keeps distinct entitySkuKey, shared historySkuKey');

    assert(normalizeSku('27GP850-B.AEU').entitySkuKey === '27GP850-B', 'LG monitor .AEU suffix should fold cleanly');

    // 12-row Hard Variant Veto Matrix
    const ip15a = makeItem('Apple iPhone 15 128GB Black MTP03PX/A', { id: 'ip1', shop: 'dateks.lv', price: 689 });
    const ip15b = makeItem('Apple iPhone 15 128GB Black MTP03HX/A', { id: 'ip2', shop: '1a.lv', price: 699 });
    const ip15Used = makeItem('Apple iPhone 15 128GB Black MTP03PX/A', { id: 'ip3', shop: 'banknote.lv', price: 520, isUsed: true });
    const ip15_256 = makeItem('Apple iPhone 15 256GB Black MTP03PX/A', { id: 'ip4', shop: '220.lv', price: 799 });
    const ip15Pro = makeItem('Apple iPhone 15 Pro 128GB Black', { id: 'ip5', price: 999 });
    const ip15Us = makeItem('Apple iPhone 15 128GB Black MTP03LL/A', { id: 'ip6', price: 680 });

    assert(checkVariantVeto(ip15a, ip15b).veto === false, 'Same EU iPhone 15 128GB variants should NOT veto');
    assert(checkVariantVeto(ip15a, ip15Used).reason === 'condition', 'Used vs new must veto (condition)');
    assert(checkVariantVeto(ip15a, ip15_256).reason === 'storage', '128GB vs 256GB must veto (storage)');
    assert(checkVariantVeto(ip15a, ip15Pro).reason === 'model_tier', 'iPhone 15 vs Pro must veto (model_tier)');
    assert(checkVariantVeto(ip15a, ip15Us).reason === 'region_sim', 'EU vs LL/A must veto (region_sim)');
    assert(checkVariantVeto(makeItem('Kingston 16GB DDR5 6000MHz CL30'), makeItem('Kingston 16GB DDR5 6000MHz CL36')).reason === 'ram_cl', 'CL30 vs CL36 must veto');
    assert(checkVariantVeto(makeItem('Kingston 32GB (2x16GB) DDR5 RGB'), makeItem('Kingston 32GB (2x16GB) DDR5')).reason === 'rgb', 'RGB vs non-RGB RAM must veto');
    assert(checkVariantVeto(makeItem('ASUS RTX 4070 12GB OC'), makeItem('ASUS RTX 4070 12GB')).reason === 'gpu_oc', 'OC vs non-OC GPU must veto');
    assert(checkVariantVeto(makeItem('LG 27" IPS Monitor'), makeItem('LG 32" IPS Monitor')).reason === 'diagonal', '27" vs 32" must veto');
    assert(checkVariantVeto(makeItem('Apple iPad Air 11" Wi-Fi 128GB'), makeItem('Apple iPad Air 11" 5G 128GB')).reason === 'cellular', 'Wi-Fi vs 5G tablet must veto');
    assert(checkVariantVeto(makeItem('AMD Ryzen 7 7800X3D Box'), makeItem('AMD Ryzen 7 7800X3D Tray')).reason === 'packaging', 'Box vs Tray CPU must veto');
    assert(checkVariantVeto(makeItem('Samsung 990 PRO 2TB SSD'), makeItem('Samsung 990 PRO 2TB Heatsink SSD')).reason === 'heatsink', 'Heatsink vs bare SSD must veto');
    assert(checkVariantVeto(makeItem('Lenovo LOQ 82XV006VPB'), makeItem('Lenovo LOQ 82XV006VLT')).reason === 'kb_layout', 'Lenovo MTM region suffix must veto (kb_layout)');
    assert(checkVariantVeto(makeItem('Philips Hue 1-pack', { price: 45 }), makeItem('Philips Hue 2-pack', { price: 79 })).reason === 'pack_qty', '1-pack vs 2-pack must veto');
    assert(checkVariantVeto(makeItem('Apple iPhone 15 128GB Black', { price: 689 }), makeItem('Apple iPhone 15 128GB Pink', { price: 689 })).reason === 'color_no_sku', 'Different colors without SKU must veto');
    assert(checkVariantVeto(makeItem('Apple iPhone 15 128GB Black MTP03PX/A', { price: 100 }), makeItem('Apple iPhone 15 128GB Black MTP03HX/A', { price: 699 })).reason === 'price_ratio', 'Extreme price ratio > 2.8x must veto');

    // groupItemsByModel merges 3 clean EU offers while isolating used & 256GB
    const ip15c = makeItem('Apple iPhone 15 128GB Black MTP03ZD/A', { id: 'ip7', shop: 'euronics.lv', price: 719 });
    const grouped = groupItemsByModel([ip15a, ip15b, ip15c, ip15Used, ip15_256]);
    assert(grouped.length === 3, `Expected 3 model groups (EU 128GB + used + 256GB), got ${grouped.length}`);
    const anchor = grouped.find((g) => g._modelOffers && g._modelOffers.length === 3);
    assert(anchor && anchor._modelShopCount === 3 && anchor._modelPriceMin === 689 && anchor._modelPriceMax === 719, `Model anchor metadata wrong: ${JSON.stringify(anchor?._modelPriceMax)}`);
  });

  test('v1.5.0 Two-pass Accessory Classifier v4 on all 5 poisonous classes', () => {
    // 1. Explicit accessory / consumable searches: usb-c kabelis, termopasta, microsd 64gb
    const cablePipe = applyPipeline([makeItem('Ugreen USB-C kabelis 2m 100W', { id: 'c1', price: 9.9, category: 'Kabeļi' })], {
      baseQuery: 'usb-c kabelis',
      hideAccessories: true,
      blacklistedShops: [],
    });
    assert(cablePipe.items.length === 1, 'Explicit "usb-c kabelis" search must keep USB-C cables');

    const pastePipe = applyPipeline([makeItem('Arctic MX-6 Termopasta 4g', { id: 'tp1', price: 6.5, category: 'Aksesuāri' })], {
      baseQuery: 'termopasta',
      hideAccessories: true,
      blacklistedShops: [],
    });
    assert(pastePipe.items.length === 1, 'Explicit "termopasta" search must keep thermal paste');

    const sdPipe = applyPipeline([makeItem('SanDisk Ultra microSDXC 64GB A1 + Adapter', { id: 'sd1', price: 8.9 })], {
      baseQuery: 'microsd 64gb',
      hideAccessories: true,
      blacklistedShops: [],
    });
    assert(sdPipe.items.length === 1, 'Explicit "microsd 64gb" search must keep microSD cards');

    // 2. Bimodal legitimate cheap vs luxury cohorts: tējkanna & pulkstenis
    const kettles = [
      ...Array.from({ length: 5 }, (_, i) => makeItem(`Esperanza Elektriskā tējkanna 1.7L #${i}`, { id: `kt_lo_${i}`, price: 12 + i, category: 'Tējkannas' })),
      ...Array.from({ length: 5 }, (_, i) => makeItem(`Smeg KLF03 Retro tējkanna 1.7L #${i}`, { id: `kt_hi_${i}`, price: 185 + i * 5, category: 'Tējkannas' })),
    ];
    const kettlePipe = applyPipeline(kettles, { baseQuery: 'tējkanna', hideAccessories: true, blacklistedShops: [] });
    assert(kettlePipe.items.length === 10, `Cheap genuine kettles must NOT be flagged as bimodal accessories, kept ${kettlePipe.items.length}/10`);

    const watches = [
      ...Array.from({ length: 5 }, (_, i) => makeItem(`Casio Classic F-91W rokas pulkstenis #${i}`, { id: `w_lo_${i}`, price: 22 + i * 2, category: 'Pulksteņi' })),
      ...Array.from({ length: 5 }, (_, i) => makeItem(`Garmin Fenix 8 AMOLED pulkstenis #${i}`, { id: `w_hi_${i}`, price: 650 + i * 20, category: 'Pulksteņi' })),
    ];
    const watchPipe = applyPipeline(watches, { baseQuery: 'pulkstenis', hideAccessories: true, blacklistedShops: [] });
    assert(watchPipe.items.length === 10, `Cheap genuine Casio watches must NOT be flagged as bimodal accessories, kept ${watchPipe.items.length}/10`);

    // 3. Explicit spare-part searches: akumulators & filtrs
    const batPipe = applyPipeline([makeItem('Makita BL1850B 18V 5.0Ah akumulators', { id: 'mk1', price: 69, category: 'Rezerves daļas' })], {
      baseQuery: 'makita akumulators',
      hideAccessories: true,
      blacklistedShops: [],
    });
    assert(batPipe.items.length === 1, 'Explicit "akumulators" search must keep batteries');

    const fltPipe = applyPipeline([makeItem('HEPA filtrs priekš Dyson V11', { id: 'dy1', price: 18, category: 'Piederumi' })], {
      baseQuery: 'dyson filtrs',
      hideAccessories: true,
      blacklistedShops: [],
    });
    assert(fltPipe.items.length === 1, 'Explicit "filtrs" search must keep replacement filters even with preposition "priekš"');

    // 4. Main-product bundle with gift accessory vs standalone accessory
    const s25Cohort = [
      makeItem('Samsung Galaxy S25 256GB + silikona vāciņš dāvanā', { id: 's25_bundle', price: 799, category: 'Viedtālruņi' }),
      makeItem('Samsung Galaxy S25 256GB Navy', { id: 's25_a', price: 789, category: 'Viedtālruņi' }),
      makeItem('Samsung Galaxy S25 256GB Silver', { id: 's25_b', price: 795, category: 'Viedtālruņi' }),
      makeItem('Silikona vāciņš Samsung Galaxy S25 Melns', { id: 's25_case1', price: 12.9, category: 'Vāciņi' }),
      makeItem('Spigen Ultra Hybrid Case for Samsung Galaxy S25', { id: 's25_case2', price: 19.9, category: 'Vāciņi' }),
      makeItem('Aizsargstikls Samsung Galaxy S25 9H', { id: 's25_glass', price: 8.5, category: 'Aizsargstikli' }),
    ];
    const s25Pipe = applyPipeline(s25Cohort, { baseQuery: 'samsung s25', hideAccessories: true, blacklistedShops: [] });
    assert(s25Pipe.items.some((it) => it.id === 's25_bundle'), 'Main-product bundle (+ vāciņš dāvanā) must be KEPT');
    assert(!s25Pipe.items.some((it) => it.id === 's25_case1' || it.id === 's25_case2' || it.id === 's25_glass'), 'Standalone S25 cases/glass must be HIDDEN');

    // 5. Exempted AirPods Pro 3 with MagSafe Charging Case vs Spigen Cover
    const apCohort = [
      makeItem('Apple AirPods Pro 3 with MagSafe Charging Case (USB-C)', { id: 'ap_real', price: 279, category: 'Piederumi « Telefoni' }),
      makeItem('Apple AirPods Pro 3 White MFHP4ZM/A', { id: 'ap_real2', price: 275, category: 'Austiņas' }),
      makeItem('Apple AirPods Pro 3 USB-C', { id: 'ap_real3', price: 285, category: 'Austiņas' }),
      makeItem('Spigen Rugged Armor Cover for AirPods Pro 3 Charging Case', { id: 'ap_spigen', price: 22.9, category: 'Vāciņi' }),
      makeItem('Silicone Case Cover for AirPods Pro 3 Charging Case', { id: 'ap_sil', price: 9.9, category: 'Vāciņi' }),
      makeItem('Elago Protective Case for AirPods Pro 3', { id: 'ap_elago', price: 14.9, category: 'Vāciņi' }),
    ];
    const apPipe = applyPipeline(apCohort, { baseQuery: 'airpods pro 3', hideAccessories: true, blacklistedShops: [] });
    assert(apPipe.items.some((it) => it.id === 'ap_real'), 'Genuine AirPods Pro 3 with MagSafe Charging Case must be KEPT');
    assert(!apPipe.items.some((it) => it.id === 'ap_spigen' || it.id === 'ap_sil'), 'Spigen/Silicone Cover for AirPods Pro 3 must be HIDDEN');
  });

  test('v1.5.0 applyPipeline: sortBy unit_price_asc, selectedFacets & groupByModel end-to-end', () => {
    const items = [
      makeItem('Samsung 990 PRO 2TB NVMe M.2 SSD MZ-V9P2T0BW', { id: 's1', shop: 'dateks.lv', price: 140 }),
      makeItem('Samsung 990 PRO 2TB NVMe M.2 SSD MZ-V9P2T0B/EU', { id: 's2', shop: '1a.lv', price: 155 }),
      makeItem('Kingston NV3 1TB NVMe M.2 SSD SNV3S/1000G', { id: 's3', shop: 'rdveikals.lv', price: 90 }),
      makeItem('Crucial MX500 2TB SATA SSD CT2000MX500SSD1', { id: 's4', shop: 'euronics.lv', price: 130 }),
      makeItem('WD Black SN850X 500GB NVMe M.2 SSD', { id: 's5', shop: '220.lv', price: 60 }),
      makeItem('Ugreen M.2 NVMe Enclosure up to 4TB USB-C', { id: 's6', shop: 'aio.lv', price: 25 }),
    ];

    // 1. unit_price_asc puts 65 €/TB (s4) < 70 €/TB (s1) < 77.5 €/TB (s2) < 90 €/TB (s3) < 120 €/TB (s5) < null (s6)
    const upRes = applyPipeline(items, { sortBy: 'unit_price_asc', blacklistedShops: [] });
    assert(
      upRes.items.map((it) => it.id).join(',') === 's4,s1,s2,s3,s5,s6',
      `Expected unit_price_asc order s4,s1,s2,s3,s5,s6, got ${upRes.items.map((it) => `${it.id}(${it._unitPrice?.label || 'null'})`).join(',')}`
    );
    assert(upRes.stats.unitPricedCount === 5, `Expected unitPricedCount=5, got ${upRes.stats.unitPricedCount}`);

    // 2. selectedFacets + groupByModel together
    const comboRes = applyPipeline(items, {
      sortBy: 'unit_price_asc',
      selectedFacets: { interface: new Set(['NVMe']) },
      groupByModel: true,
      blacklistedShops: [],
    });
    assert(comboRes.stats.facetFilteredCount === 2, `Expected 2 non-NVMe items filtered (SATA + Enclosure), got ${comboRes.stats.facetFilteredCount}`);
    assert(comboRes.stats.groupedCount === 1, `Expected 1 merged Samsung 990 PRO 2TB offer, got ${comboRes.stats.groupedCount}`);
    assert(comboRes.items.length === 3, `Expected 3 visible anchors after NVMe facet + model grouping, got ${comboRes.items.length}`);
    const groupedAnchor = comboRes.items.find((it) => it.id === 's1');
    assert(
      groupedAnchor &&
        groupedAnchor._modelOffers?.length === 2 &&
        groupedAnchor._modelShopCount === 2 &&
        groupedAnchor._modelPriceMin === 140 &&
        groupedAnchor._modelPriceMax === 155,
      `Grouped anchor invalid: ${JSON.stringify(groupedAnchor?._modelOffers?.length)}`
    );
    // Baymard cross-filtering: SATA option still appears with count 1 in interface facet group!
    const ifaceGroup = comboRes.facetGroups.find((g) => g.key === 'interface');
    assert(ifaceGroup && ifaceGroup.options.some((o) => o.value === 'SATA' && o.count === 1), `Cross-filtered SATA count missing: ${JSON.stringify(ifaceGroup)}`);
  });

  test('v1.5.0 Audit regression guards: 1x16GB RAM €/GB, SODIMM Laptop, stale facets, all-accessory page 1, nativeUnitPrice delivery & maxPerShop+groupByModel', () => {
    // RedTeam-6: 16 GB (1 x 16 GB) - 5600 MHz - C40 must NOT be ramAmbiguous, extracts CL40 & €/GB
    const ram220 = makeItem('Operatīvā atmiņa (RAM) Kingston Fury Beast DDR5 16 GB (1 x 16 GB) - 5600 MHz - C40', { id: 'r220', price: 327.73 });
    const ram220Specs = extractSpecs(ram220);
    assert(ram220Specs.profile === 'ram' && ram220Specs.ramGb === 16 && !ram220Specs.ramAmbiguous && ram220Specs.cl === 40, `1x16GB RAM parse failed: ${JSON.stringify(ram220Specs)}`);
    const ram220Up = computeUnitPrice(ram220, ram220Specs);
    assert(ram220Up && Math.abs(ram220Up.value - 20.48) < 0.02, `1x16GB €/GB failed: ${JSON.stringify(ram220Up)}`);

    // P2-1 & P2-5: SODIMM Laptop -> ram, NVMe SSD PS5 -> storage, Core i7-14700K -> cpu, MacBook 64GB 512GB -> 64 RAM / 512 Storage
    assert(extractSpecs(makeItem('Kingston FURY Impact 16GB DDR5-6000 SODIMM Laptop')).profile === 'ram', 'SODIMM Laptop must be ram profile');
    assert(extractSpecs(makeItem('WD Black SN850P 2TB NVMe SSD PS5')).profile === 'storage', 'NVMe SSD PS5 must be storage profile');
    assert(extractSpecs(makeItem('Sony PlayStation 5 Slim 1TB SSD PS5')).profile === 'composite', 'PlayStation 5 console with 1TB SSD must remain composite');
    assert(extractSpecs(makeItem('Intel Core i7-14700K Box')).profile === 'cpu', 'Intel Core i7-14700K Box must be cpu profile');
    const mb64 = extractSpecs(makeItem('Apple MacBook Pro 14 M4 Max 64GB 512GB'));
    assert(mb64.ramGb === 64 && mb64.storageGb === 512, `MacBook 64GB 512GB misassigned: ${JSON.stringify(mb64)}`);
    const ipMax = extractSpecs(makeItem('Apple iPhone 17 Pro Max 256GB Desert Titanium'));
    assert(ipMax.storageGb === 256, `iPhone 17 Pro Max 256GB must not trigger UPTO max guard: ${JSON.stringify(ipMax)}`);

    // P1-4: Stale selectedFacets on empty/mismatched items keeps active facet visible in sidebar so user can clear it
    const staleFacets = buildFacetGroups([makeItem('Samsung 990 PRO 2TB NVMe SSD', { id: 'st1', price: 140 })], { ddr: new Set(['DDR5']) });
    assert(staleFacets.length === 1 && staleFacets[0].key === 'ddr' && staleFacets[0].options[0].selected === true, `Stale facet must stay visible: ${JSON.stringify(staleFacets)}`);

    // P1-5: All-accessory page 1 (n>=6, no bimodal phones yet, uniform Piederumi category) catches soft stopwords
    const allAccPage = Array.from({ length: 8 }, (_, i) =>
      makeItem(`USB-C kabelis 2m #${i}`, { id: `acc_p1_${i}`, price: 6 + i, category: 'Piederumi' })
    );
    const accP1Pipe = applyPipeline(allAccPage, { baseQuery: 'iphone 17', hideAccessories: true, blacklistedShops: [] });
    assert(accP1Pipe.items.length === 0, `All-accessory page 1 cables must be hidden, leaked ${accP1Pipe.items.length}`);

    // P1-6: nativeUnitPrice scales with includeDeliveryInPrice
    const natItem = makeItem('Kafija 1kg', { id: 'nat1', price: 12, deliveryCost: 4, nativeUnitPrice: { value: 12, unit: 'kg', raw: '12,00 €/kg' } });
    const natPipe = applyPipeline([natItem], { includeDeliveryInPrice: true, blacklistedShops: [] });
    assert(natPipe.items[0]._unitPrice?.value === 16, `nativeUnitPrice must scale with delivery (16 €/kg), got ${natPipe.items[0]._unitPrice?.value}`);

    // P1-3: groupByModel + maxPerShop=1 must NOT trap multi-shop models from competing shops inside _shopExtras
    const mItems = [
      makeItem('Samsung 990 PRO 2TB NVMe SSD MZ-V9P2T0BW', { id: 'm1a', shop: 'dateks.lv', price: 140 }),
      makeItem('Samsung 990 PRO 2TB NVMe SSD MZ-V9P2T0B/EU', { id: 'm1b', shop: '1a.lv', price: 145 }),
      makeItem('Samsung 990 PRO 1TB NVMe SSD MZ-V9P1T0BW', { id: 'm2a', shop: 'dateks.lv', price: 95 }),
      makeItem('Samsung 990 PRO 1TB NVMe SSD MZ-V9P1T0B/EU', { id: 'm2b', shop: 'euronics.lv', price: 99 }),
    ];
    const mPipe = applyPipeline(mItems, { groupByModel: true, maxPerShop: 1, blacklistedShops: [] });
    assert(mPipe.items.length === 2, `Multi-shop model groups must not be collapsed into _shopExtras, got ${mPipe.items.length}`);

    // P2-6: Transitive null-anchor veto prevents 128GB & 256GB merging through a short-SKU anchor
    const shortS = makeItem('Samsung Galaxy S24 SM-S921B', { id: 'ts0', price: 650, skus: ['SM-S921B'] });
    const s128 = makeItem('Samsung Galaxy S24 128GB SM-S921B', { id: 'ts1', price: 660, skus: ['SM-S921B'] });
    const s256 = makeItem('Samsung Galaxy S24 256GB SM-S921B', { id: 'ts2', price: 720, skus: ['SM-S921B'] });
    const tGrouped = groupItemsByModel([shortS, s128, s256]);
    assert(tGrouped.length === 2, `128GB and 256GB must not merge transitively via null-capacity anchor, got ${tGrouped.length}`);
  });

  // ==================== v2.0.0 UNIT TESTS (42–51) ====================

  test('v2.0.0 omnibusStore: delta encoding, same-day min dedup, 30d pruning, LRU protected SKUs & getOmnibusSeries', () => {
    resetOmnibusForTests();
    try {
      const baseDay = 20500;
      const dayTs = (d) => d * 86400000 + 3600000;
      assert(getEpochDay(dayTs(baseDay)) === baseDay, 'getEpochDay must match epoch day');

      const ssd1 = makeItem('Samsung 990 PRO 2TB NVMe SSD MZ-V9P2T0BW', { shop: 'cheapshop.lv', price: 165 });
      const ssd2 = makeItem('Samsung 990 PRO 2TB NVMe SSD MZ-V9P2T0B/EU', { shop: 'dateks.lv', price: 175 });
      const histKey = getHistorySkuKeyForItem(ssd1);
      assert(histKey && histKey === getHistorySkuKeyForItem(ssd2), `Regional EU/BW SSD variants should share historySkuKey: ${histKey}`);

      // Day D-35 (must be pruned once D is recorded), D-10, D-5, and same-day D with higher & lower observations
      recordItemsToOmnibus([makeItem(ssd1.title, { shop: 'cheapshop.lv', price: 120 })], {
        trustedShops: ['dateks.lv'],
        nowTs: dayTs(baseDay - 35),
      });
      recordItemsToOmnibus(
        [
          makeItem(ssd1.title, { shop: 'cheapshop.lv', price: 160 }),
          makeItem(ssd2.title, { shop: 'dateks.lv', price: 170 }),
        ],
        { trustedShops: ['dateks.lv'], nowTs: dayTs(baseDay - 10) }
      );
      recordItemsToOmnibus(
        [
          makeItem(ssd1.title, { shop: 'cheapshop.lv', price: 155 }),
          makeItem(ssd2.title, { shop: 'dateks.lv', price: 168 }),
        ],
        { trustedShops: ['dateks.lv'], nowTs: dayTs(baseDay - 5) }
      );
      // Same-day dedup: higher price first, then lower price -> keeps min only
      recordItemsToOmnibus([makeItem(ssd1.title, { shop: 'cheapshop.lv', price: 180 })], {
        trustedShops: ['dateks.lv'],
        nowTs: dayTs(baseDay),
      });
      recordItemsToOmnibus(
        [
          makeItem(ssd1.title, { shop: 'cheapshop.lv', price: 149 }),
          makeItem(ssd2.title, { shop: 'dateks.lv', price: 159 }),
          makeItem(ssd1.title, { shop: 'other.lv', price: 152 }),
        ],
        { trustedShops: ['dateks.lv'], nowTs: dayTs(baseDay) }
      );

      const snap = exportOmnibusSnapshot();
      const entry = snap.skus[histKey];
      assert(entry && entry.p.length === 3, `Expected 3 points after 30d pruning (D-10, D-5, D), got ${entry?.p?.length}`);
      assert(entry.p[0][0] === baseDay - 10 && entry.p[1][0] === 5 && entry.p[2][0] === 5, `Delta encoding broken: ${JSON.stringify(entry.p)}`);
      assert(entry.p[2][1] === 14900 && entry.p[2][3] === 15900, `Same-day min dedup failed: ${JSON.stringify(entry.p[2])}`);

      const series = getOmnibusSeries(histKey, 149);
      assert(series && series.daysCount === 3, 'getOmnibusSeries should return 3 days');
      assert(series.min30All === 149 && series.max30All === 160 && series.min30Trusted === 159, `Series bounds wrong: ${JSON.stringify(series)}`);
      assert(series.isNewLow30d === true && series.isAboveMin30Pct === false, 'New 30d low flag wrong');

      const highSeries = getOmnibusSeries(histKey, 185);
      assert(highSeries.isAboveMin30Pct === true && highSeries.isNewLow30d === false, '+15% above min flag wrong');

      // LRU eviction respects 500-SKU cap AND protects pinned/cart SKUs
      const protectedSku = 'PROT9999X1';
      recordItemsToOmnibus(
        [makeItem(`Protected Item ${protectedSku}`, { shop: 'dateks.lv', price: 200, skus: [protectedSku] })],
        { nowTs: dayTs(baseDay - 20), protectedSkus: new Set([protectedSku]) }
      );
      const bulk = [];
      for (let i = 0; i < 510; i++) {
        const code = `SKU${String(i).padStart(5, '0')}X`;
        bulk.push(makeItem(`Bulk Product ${code}`, { id: `b_${i}`, shop: '1a.lv', price: 100 + i, skus: [code] }));
      }
      recordItemsToOmnibus(bulk, { nowTs: dayTs(baseDay), protectedSkus: new Set([protectedSku]) });
      const stats = getOmnibusStats();
      assert(stats.skuCount <= 500, `SKU cap exceeded: ${stats.skuCount}`);
      assert(getOmnibusSeries(protectedSku, 200) !== null, 'Protected SKU must survive 500-SKU LRU eviction');
      assert(stats.approxBytes > 0 && stats.shopCount >= 2, 'getOmnibusStats should report positive bytes & shops');
    } finally {
      resetOmnibusForTests();
    }
  });

  test('v2.0.0 Backup v2: exportSettingsJson + parseImportedBackupJson (settings + cart + omnibus) & v1 compatibility', () => {
    const sampleSettings = mergeSettings({ blacklistedShops: ['joom.com'], metaSearchEnabled: true, viewMode: 'list' });
    const sampleCart = sanitizeCart({
      v: 1,
      slots: [
        {
          id: 'slot_demo',
          label: 'Samsung 990 PRO 2TB',
          query: 'MZ-V9P2T0BW',
          historySkuKey: 'MZV9P2T0',
          anchorPrice: 149,
          updatedAt: 1700000000000,
          offers: [{ shop: 'dateks.lv', priceCents: 14900, url: 'https://www.salidzini.lv/click?id=1' }],
        },
      ],
    });
    const sampleOmnibus = {
      v: 1,
      shops: ['dateks.lv'],
      skus: { MZV9P2T0: { l: 20500, p: [[20500, 14900, 0, 14900, 0]] } },
    };

    const exported = exportSettingsJson(sampleSettings, { cart: sampleCart, omnibus: sampleOmnibus });
    const rawObj = JSON.parse(exported);
    assert(rawObj._format === 'lv-price-pro-backup' && rawObj._version === 2, 'Backup v2 envelope invalid');

    const parsedV2 = parseImportedBackupJson(exported);
    assert(parsedV2.version === 2, 'Expected version 2');
    assert(parsedV2.settings.metaSearchEnabled === true && parsedV2.settings.viewMode === 'list', 'v2 settings not restored');
    assert(parsedV2.cart && parsedV2.cart.slots.length === 1 && parsedV2.cart.slots[0].id === 'slot_demo', 'v2 cart not restored');
    assert(parsedV2.omnibus && parsedV2.omnibus.skus.MZV9P2T0, 'v2 omnibus not restored');

    // v1 wrapped settings compatibility
    const v1Json = JSON.stringify({
      _format: 'lv-price-pro-settings',
      settings: { blacklistedShops: ['temu.com'], viewMode: 'grid' },
    });
    const parsedV1 = parseImportedBackupJson(v1Json);
    assert(parsedV1.version === 1 && parsedV1.cart === null && parsedV1.omnibus === null, 'v1 wrapper compatibility broken');
    assert(parsedV1.settings.viewMode === 'grid' && parsedV1.settings.blacklistedShops.includes('temu.com'), 'v1 settings mismatch');

    // Legacy raw settings JSON compatibility
    const rawLegacy = parseImportedBackupJson(JSON.stringify({ blacklistedShops: ['joom.com'], viewMode: 'table' }));
    assert(rawLegacy.version === 1 && rawLegacy.settings.viewMode === 'table', 'Raw legacy JSON compatibility broken');
  });

  test('v2.0.0 sparkline.js: <3d null guard, >=3d SVG createElementNS rendering, IQR outlier clipping & Omnibus badges', () => {
    const shortSeries = {
      historySkuKey: 'TEST1234',
      daysCount: 2,
      min30All: 100,
      max30All: 110,
      min30Trusted: 105,
      currentPrice: 100,
      isNewLow30d: true,
      isAboveMin30Pct: false,
      pointsAll: [
        { day: 20500, price: 110, shop: '1a.lv' },
        { day: 20501, price: 100, shop: 'dateks.lv' },
      ],
      pointsTrusted: [{ day: 20501, price: 105, shop: 'dateks.lv' }],
    };
    assert(createSparklineNode(shortSeries) === null, '< 3 days must return null sparkline');

    const outlierSeries = {
      historySkuKey: 'TEST1234',
      daysCount: 5,
      min30All: 100,
      max30All: 9999,
      min30Trusted: 102,
      currentPrice: 100,
      isNewLow30d: true,
      isAboveMin30Pct: false,
      pointsAll: [
        { day: 20500, price: 104, shop: 'a.lv' },
        { day: 20501, price: 102, shop: 'a.lv' },
        { day: 20502, price: 9999, shop: 'crazy.lv' },
        { day: 20503, price: 101, shop: 'a.lv' },
        { day: 20504, price: 100, shop: 'dateks.lv' },
      ],
      pointsTrusted: [
        { day: 20500, price: 106, shop: 'dateks.lv' },
        { day: 20504, price: 102, shop: 'dateks.lv' },
      ],
    };
    const svg = createSparklineNode(outlierSeries, { width: 92, height: 24 });
    assert(svg && svg.tagName.toLowerCase() === 'svg', 'Expected SVG element for >= 3 days');
    assert(svg.namespaceURI === 'http://www.w3.org/2000/svg', 'SVG must use SVG namespace via createElementNS');
    const polylines = svg.querySelectorAll('polyline');
    assert(polylines.length === 2, `Expected 2 polylines (all + trusted), got ${polylines.length}`);
    // Verify IQR clipping kept normal points vertically separated (not flattened to identical y!)
    const allYs = polylines[0]
      .getAttribute('points')
      .trim()
      .split(/\s+/)
      .map((pair) => Number(pair.split(',')[1]));
    assert(Math.abs(allYs[0] - allYs[4]) >= 1.5, `IQR clipping failed to preserve normal price spread: ${allYs.join(',')}`);

    // Omnibus badges
    assert(createOmnibusBadgeNode({ ...shortSeries, daysCount: 1 }, 100) === null, 'daysCount < 2 must return null badge');
    const lowBadge = createOmnibusBadgeNode(shortSeries, 100);
    assert(lowBadge && lowBadge.className.includes('lvpp-badge-omnibus-low'), 'Expected low badge at min30');
    const nearBadge = createOmnibusBadgeNode(shortSeries, 104);
    assert(nearBadge && nearBadge.className.includes('lvpp-badge-omnibus-near'), 'Expected near badge at +4%');
    const midBadge = createOmnibusBadgeNode(shortSeries, 110);
    assert(midBadge === null, 'Expected null badge in neutral +10% band');
    const highBadge = createOmnibusBadgeNode(shortSeries, 120);
    assert(highBadge && highBadge.className.includes('lvpp-badge-omnibus-high') && highBadge.textContent.includes('+20%'), 'Expected +20% high badge');
  });

  test('v2.0.0 filterEngine MAD + Modified Z-Score: suspicious_low dumping alert, honest good_deal & PVN 0% guard', () => {
    const cohort = [
      makeItem('Sony WH-1000XM5 Bait', { id: 'a_bait', shop: 'shady.lv', price: 150 }),
      makeItem('Sony WH-1000XM5 Honest Deal', { id: 'a_deal', shop: 'dateks.lv', price: 245 }),
      makeItem('Sony WH-1000XM5 PVN0 Deal', { id: 'a_pvn0', shop: 'vat0.lv', price: 245, isVatZero: true }),
      makeItem('Sony WH-1000XM5 #1', { id: 'a1', shop: '1a.lv', price: 298 }),
      makeItem('Sony WH-1000XM5 #2', { id: 'a2', shop: 'rdveikals.lv', price: 300 }),
      makeItem('Sony WH-1000XM5 #3', { id: 'a3', shop: 'euronics.lv', price: 302 }),
      makeItem('Sony WH-1000XM5 #4', { id: 'a4', shop: '220.lv', price: 305 }),
      makeItem('Sony WH-1000XM5 #5', { id: 'a5', shop: 'm79.lv', price: 308 }),
      makeItem('Sony WH-1000XM5 #6', { id: 'a6', shop: 'aio.lv', price: 310 }),
      makeItem('Sony WH-1000XM5 #7', { id: 'a7', shop: 'balticdata.lv', price: 315 }),
    ];

    const pipe = applyPipeline(cohort, { blacklistedShops: [], deduplicate: false });
    const byId = new Map(pipe.items.map((it) => [it.id, it]));
    assert(byId.get('a_bait')?._priceAnomaly?.kind === 'suspicious_low', `Bait 150€ must trigger suspicious_low, got ${JSON.stringify(byId.get('a_bait')?._priceAnomaly)}`);
    assert(byId.get('a_deal')?._priceAnomaly?.kind === 'good_deal', `Honest 245€ must trigger good_deal, got ${JSON.stringify(byId.get('a_deal')?._priceAnomaly)}`);
    assert(byId.get('a_pvn0')?._priceAnomaly === null, `PVN 0% 245€ must NOT get good_deal badge, got ${JSON.stringify(byId.get('a_pvn0')?._priceAnomaly)}`);
    assert(byId.get('a2')?._priceAnomaly === null, 'Median item must have null anomaly');

    // Cohort < 5 eligible items -> never flags anomalies
    const small = cohort.slice(0, 4);
    const smallRes = computeCohortPriceAnomalies(small);
    assert(smallRes.eligibleCount === 4 && small.every((it) => it._priceAnomaly === null), 'n < 5 must disable anomaly detection');
  });

  test('v2.0.0 formatters EU Price Parity: Amazon.de OSS VAT (/1.0168), 59€ threshold, QWERTZ warning, Geizhals & Hagglezon URLs', () => {
    assert(EU_OSS_VAT_DIVISOR === 1.0168 && AMAZON_DE_FREE_SHIP_EUR === 59, 'EU OSS constants mismatch');

    const ssdParity = computeAmazonDeParity(101.68, { title: 'Samsung 990 PRO 2TB SSD' });
    assert(ssdParity && ssdParity.deBreakEvenEur === 100, `Expected 100€ break-even, got ${ssdParity?.deBreakEvenEur}`);
    assert(ssdParity.freeShipEligible === true && ssdParity.qwertzWarning === false, 'SSD >= 59€ parity flags wrong');
    assert(ssdParity.tooltip.includes('1.0168') && ssdParity.tooltip.includes('59'), 'Tooltip missing OSS/59€ hint');

    const kbParity = computeAmazonDeParity(45, { title: 'Logitech MX Keys Wireless Keyboard' });
    assert(kbParity && kbParity.freeShipEligible === false && kbParity.qwertzWarning === true, 'Keyboard < 59€ must flag QWERTZ & paid shipping');
    assert(kbParity.tooltip.includes('QWERTZ'), 'Keyboard tooltip must warn about QWERTZ');

    const laptopParity = computeAmazonDeParity(1199, { title: 'Lenovo ThinkPad T14 Gen 5 Laptop' });
    assert(laptopParity && laptopParity.qwertzWarning === true && laptopParity.freeShipEligible === true, 'Laptop must trigger QWERTZ warning');

    const skuItem = { title: 'Samsung 990 PRO 2TB', skus: ['MZ-V9P2T0BW'] };
    assert(buildGeizhalsUrl(skuItem) === 'https://geizhals.eu/?fs=MZ-V9P2T0BW', `Geizhals URL wrong: ${buildGeizhalsUrl(skuItem)}`);
    assert(buildHagglezonUrl(skuItem) === 'https://www.hagglezon.com/en/s/MZ-V9P2T0BW', `Hagglezon URL wrong: ${buildHagglezonUrl(skuItem)}`);
  });

  test('v2.0.0 cartStore: buildCartSlotFromItem with variant veto, 8-slot/15-offer caps & URL sanitization', () => {
    const anchor = makeItem('Apple iPhone 15 128GB Black MTP03PX/A', { id: 'c_a', shop: 'dateks.lv', price: 699 });
    const pool = [
      anchor,
      makeItem('Apple iPhone 15 128GB Black MTP03HX/A', { id: 'c_b', shop: '1a.lv', price: 709 }),
      makeItem('Apple iPhone 15 256GB Black MTP03PX/A', { id: 'c_veto_cap', shop: 'rdveikals.lv', price: 799 }),
      makeItem('Apple iPhone 15 128GB Black MTP03PX/A', { id: 'c_veto_used', shop: '220.lv', price: 540, isUsed: true }),
      makeItem('Apple iPhone 15 128GB Black MTP03PX/A', { id: 'c_veto_ad', shop: 'adshop.lv', price: 650, isSponsored: true }),
    ];
    for (let i = 0; i < 20; i++) {
      pool.push(
        makeItem('Apple iPhone 15 128GB Black MTP03ZD/A', {
          id: `c_extra_${i}`,
          shop: `shop${i}.lv`,
          price: 710 + i * 5,
        })
      );
    }

    const slot = buildCartSlotFromItem(anchor, pool);
    assert(slot && slot.offers.length === MAX_OFFERS_PER_SLOT, `Expected ${MAX_OFFERS_PER_SLOT} capped offers, got ${slot?.offers?.length}`);
    assert(!slot.offers.some((o) => o.shop === 'rdveikals.lv' || o.shop === '220.lv' || o.shop === 'adshop.lv'), 'Variant veto/used/sponsored must be excluded from cart slot');
    assert(slot.offers[0].shop === 'dateks.lv' && slot.offers[0].priceCents === 69900, 'Cheapest offer must be preserved first');

    // 8-slot cap & removal
    let cart = { v: 1, slots: [] };
    for (let i = 0; i < 10; i++) {
      const s = buildCartSlotFromItem(
        makeItem(`Unique Product ${i} SKU000${i}Z`, { id: `u_${i}`, shop: 'dateks.lv', price: 50 + i }),
        []
      );
      cart = upsertCartSlot(cart, s);
    }
    assert(cart.slots.length === MAX_CART_SLOTS, `Cart must cap at ${MAX_CART_SLOTS} slots, got ${cart.slots.length}`);
    const removedId = cart.slots[0].id;
    cart = removeCartSlot(cart, removedId);
    assert(cart.slots.length === MAX_CART_SLOTS - 1, 'removeCartSlot failed');

    // Strict https?:// URL sanitization
    const dirty = sanitizeCart({
      v: 1,
      slots: [
        {
          id: 'xss_slot',
          label: 'Test',
          image: 'javascript:alert(1)',
          offers: [
            { shop: 'dateks.lv', priceCents: 1000, url: 'javascript:evil()' },
            { shop: '1a.lv', priceCents: 1100, url: 'https://www.salidzini.lv/click?id=9' },
          ],
        },
      ],
    });
    assert(dirty.slots[0].image === '', 'javascript: slot image must be stripped');
    assert(dirty.slots[0].offers[0].url === '', 'javascript: offer url must be stripped');
    assert(dirty.slots[0].offers[1].url === 'https://www.salidzini.lv/click?id=9', 'Valid https URL must be kept');
  });

  test('v2.0.0 isopSolver exactness: 1-shop vs multi-shop, freeShippingThreshold 2-opt, non-waivable serviceFee, pickup, unknown delivery & trustedOnly', () => {
    // 1. Multi-shop beats 1-shop + savings calculation + trustedOnly filtering
    const slotsA = [
      {
        id: 's1',
        label: 'RAM',
        offers: [
          { shop: 'dateks.lv', priceCents: 10000, deliveryCents: 500, rating: 4.9 },
          { shop: 'cheap1.lv', priceCents: 7000, deliveryCents: 400, rating: 3.1 },
          { shop: '1a.lv', priceCents: 9500, deliveryCents: 300, rating: 4.5 },
        ],
      },
      {
        id: 's2',
        label: 'SSD',
        offers: [
          { shop: 'dateks.lv', priceCents: 10000, deliveryCents: 500, rating: 4.9 },
          { shop: 'cheap2.lv', priceCents: 7000, deliveryCents: 400, rating: 3.2 },
          { shop: '1a.lv', priceCents: 9500, deliveryCents: 300, rating: 4.5 },
        ],
      },
    ];
    const resA = solveBasketIsop(slotsA, { trustedShops: ['dateks.lv', '1a.lv'] });
    assert(resA.oneShop.feasible && resA.oneShop.totalCents === 19300, `1-shop expected 19300 (1a.lv), got ${resA.oneShop.totalCents}`);
    assert(resA.minTotal.feasible && resA.minTotal.totalCents === 14800, `minTotal expected 14800, got ${resA.minTotal.totalCents}`);
    assert(resA.minTotal.savingsVsOneShopCents === 4500, `Expected 4500 cents savings, got ${resA.minTotal.savingsVsOneShopCents}`);
    assert(resA.trustedOnly.feasible && resA.trustedOnly.totalCents === 19300, `trustedOnly expected 19300, got ${resA.trustedOnly.totalCents}`);

    // 2. Free-shipping threshold 2-opt consolidation + non-waivable serviceFee
    const slotsB = [
      {
        id: 't1',
        label: 'Item 1',
        offers: [
          { shop: 'thresh.lv', priceCents: 3000, deliveryCents: 1000, freeThresholdCents: 5000, serviceFeeCents: 350 },
          { shop: 'solo1.lv', priceCents: 2800, deliveryCents: 800, serviceFeeCents: 0 },
        ],
      },
      {
        id: 't2',
        label: 'Item 2',
        offers: [
          { shop: 'thresh.lv', priceCents: 3000, deliveryCents: 1000, freeThresholdCents: 5000, serviceFeeCents: 350 },
          { shop: 'solo2.lv', priceCents: 2800, deliveryCents: 800, serviceFeeCents: 0 },
        ],
      },
    ];
    const resB = solveBasketIsop(slotsB);
    // thresh.lv together: 6000 items + 0 waived ship + 350 non-waivable serviceFee = 6350 vs solo1+solo2 = 7200
    assert(resB.minTotal.feasible && resB.minTotal.totalCents === 6350, `Threshold+serviceFee expected 6350, got ${resB.minTotal.totalCents}`);
    assert(resB.minTotal.shippingCents === 0 && resB.minTotal.serviceFeeCents === 350, 'Shipping must waive while serviceFee remains non-waivable');
    assert(resB.minTotal.shops[0].freeThresholdMet === true, 'freeThresholdMet must be true');

    // 3. Pickup mode & unknown delivery propagation
    const slotsC = [
      {
        id: 'p1',
        label: 'Mouse',
        offers: [
          { shop: 'pickup.lv', priceCents: 5000, deliveryCents: 600, pickupAvailable: true, pickupFeeCents: 0 },
          { shop: 'mystery.lv', priceCents: 4900, deliveryCents: null, pickupAvailable: false },
        ],
      },
    ];
    const resCourier = solveBasketIsop(slotsC, { pickupMode: false });
    assert(resCourier.minTotal.shops[0].shop === 'mystery.lv' && resCourier.minTotal.hasUnknownDelivery === true, 'Unknown delivery flag must propagate');
    const resPickup = solveBasketIsop(slotsC, { pickupMode: true });
    assert(resPickup.minTotal.shops[0].shop === 'mystery.lv' && resPickup.oneShop.totalCents === 4900, 'Pickup cheaper option still evaluated');

    const slotsPOnly = [
      {
        id: 'p2',
        label: 'Headset',
        offers: [
          { shop: 'pickup.lv', priceCents: 5000, deliveryCents: 600, pickupAvailable: true, pickupFeeCents: 0 },
          { shop: 'shiponly.lv', priceCents: 4900, deliveryCents: 500, pickupAvailable: false },
        ],
      },
    ];
    const resPOnly = solveBasketIsop(slotsPOnly, { pickupMode: true });
    assert(resPOnly.minTotal.totalCents === 5000 && resPOnly.minTotal.shops[0].usedPickup === true, `Pickup mode should pick 5000€ free pickup over 5400€ courier, got ${resPOnly.minTotal.totalCents}`);
  });

  test('v2.0.0 isopSolver performance & brute-force oracle: 8x15 < 15ms and exact match on multi-shop threshold cases', () => {
    // 1. Deterministic brute-force oracle on 4 slots x 5 shops with thresholds & service fees
    const shopConfigs = [
      { shop: 's0.lv', ship: 500, thresh: 12000, fee: 0 },
      { shop: 's1.lv', ship: 900, thresh: 9000, fee: 200 },
      { shop: 's2.lv', ship: 350, thresh: null, fee: 100 },
      { shop: 's3.lv', ship: 700, thresh: 15000, fee: 0 },
      { shop: 's4.lv', ship: 450, thresh: 8000, fee: 150 },
    ];
    const priceGrid = [
      [4200, 4600, 4100, 4500, 4300],
      [5100, 4800, 5300, 4900, 4700],
      [3500, 3900, 3600, 3400, 3800],
      [6200, 5900, 6500, 5800, 6100],
    ];
    const oracleSlots = priceGrid.map((row, k) => ({
      id: `o_${k}`,
      label: `Item ${k}`,
      offers: row.map((p, s) => ({
        shop: shopConfigs[s].shop,
        priceCents: p,
        deliveryCents: shopConfigs[s].ship,
        freeThresholdCents: shopConfigs[s].thresh,
        serviceFeeCents: shopConfigs[s].fee,
      })),
    }));

    let bruteMin = Infinity;
    for (let a = 0; a < 5; a++) {
      for (let b = 0; b < 5; b++) {
        for (let c = 0; c < 5; c++) {
          for (let d = 0; d < 5; d++) {
            const pick = [a, b, c, d];
            const sub = [0, 0, 0, 0, 0];
            const cnt = [0, 0, 0, 0, 0];
            let total = 0;
            for (let k = 0; k < 4; k++) {
              const s = pick[k];
              total += priceGrid[k][s];
              sub[s] += priceGrid[k][s];
              cnt[s]++;
            }
            for (let s = 0; s < 5; s++) {
              if (cnt[s] === 0) continue;
              total += shopConfigs[s].fee;
              if (!(shopConfigs[s].thresh && sub[s] >= shopConfigs[s].thresh)) {
                total += shopConfigs[s].ship;
              }
            }
            if (total < bruteMin) bruteMin = total;
          }
        }
      }
    }
    const oracleRes = solveBasketIsop(oracleSlots);
    assert(oracleRes.minTotal.feasible && oracleRes.minTotal.isExactOptimal, 'Oracle case must solve to exact optimum');
    assert(oracleRes.minTotal.totalCents === bruteMin, `ISOP ${oracleRes.minTotal.totalCents} != brute-force oracle ${bruteMin}`);

    // 2. 8x15 performance benchmark (< 15ms)
    let seed = 424242;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const bigSlots = Array.from({ length: 8 }, (_, k) => ({
      id: `perf_${k}`,
      label: `Part ${k}`,
      offers: Array.from({ length: 15 }, (_, s) => ({
        shop: `shop${s}.lv`,
        priceCents: 3000 + Math.floor(rand() * 2500) + k * 500,
        deliveryCents: 299 + (s % 5) * 150,
        freeThresholdCents: s % 3 === 0 ? 12000 : null,
        serviceFeeCents: s % 4 === 0 ? 199 : 0,
        rating: 3.5 + (s % 4) * 0.4,
      })),
    }));
    const perfRes = solveBasketIsop(bigSlots, { trustedShops: ['shop0.lv', 'shop1.lv', 'shop2.lv', 'shop3.lv'] });
    assert(perfRes.minTotal.feasible, '8x15 stress case must produce feasible solution');
    assert(perfRes.elapsedMs < 15, `8x15 ISOP exceeded 15ms budget: ${perfRes.elapsedMs}ms`);
  });

  test('v2.0.0 metaSearch mergeCrossSiteOffers: S+K field fusion, variant veto isolation & collision-free unmatched IDs', () => {
    const primary = [
      makeItem('Samsung 990 PRO 2TB NVMe SSD MZ-V9P2T0BW', {
        id: 'shared_id_1',
        source: 'salidzini',
        shop: 'Dateks.lv',
        price: 155,
        rating: 4.9,
        reviews: '8.4K',
        deliveryCost: 3.5,
        stockText: 'Ir',
        url: 'https://www.salidzini.lv/click?id=1',
      }),
      makeItem('Apple iPhone 15 128GB Black MTP03PX/A', {
        id: 's_ip128',
        source: 'salidzini',
        shop: '1a.lv',
        price: 699,
      }),
    ];
    const secondary = [
      makeItem('Samsung 990 PRO 2TB SSD M.2 MZ-V9P2T0BW', {
        id: 'k_ssd_1',
        source: 'kurpirkt',
        shop: 'dateks.lv',
        price: 154,
        rating: null,
        deliveryCost: null,
        stockText: '15+ gab. noliktavā',
        url: 'https://www.kurpirkt.lv/out.php?pid=99',
      }),
      // Different capacity at same shop within 2% price -> variant veto MUST keep separate!
      makeItem('Apple iPhone 15 256GB Black MTP03PX/A', {
        id: 'k_ip256',
        source: 'kurpirkt',
        shop: '1a.lv',
        price: 705,
      }),
      // Unmatched secondary item with colliding ID -> must get unique collision-free ID
      makeItem('Kingston NV3 1TB NVMe SSD', {
        id: 'shared_id_1',
        source: 'kurpirkt',
        shop: 'rdveikals.lv',
        price: 69,
      }),
    ];

    const merged = mergeCrossSiteOffers(primary, secondary);
    assert(merged.length === 4, `Expected 4 merged items (1 fused + 1 primary + 2 unmatched), got ${merged.length}`);

    const fused = merged.find((it) => it.mergedSources?.length === 2);
    assert(fused, 'Expected 1 fused S+K item');
    assert(fused.mergedSources.join('+') === 'salidzini+kurpirkt', `Wrong mergedSources: ${fused.mergedSources}`);
    assert(fused.price === 154, `Fused item should pick lower price 154€, got ${fused.price}`);
    assert(fused.rating === 4.9 && fused.deliveryCost === 3.5, 'Fused item must retain Salidzini rating & delivery');
    assert(fused.stockText === '15+ gab. noliktavā', `Fused item must adopt richer KurPirkt stock text, got ${fused.stockText}`);
    assert(fused.url === 'https://www.kurpirkt.lv/out.php?pid=99' && fused.secondaryUrl === 'https://www.salidzini.lv/click?id=1', 'Fused URLs wrong');

    const ids = merged.map((it) => it.id);
    assert(new Set(ids).size === ids.length, `Duplicate IDs after cross-site merge: ${ids.join(',')}`);
  });

  test('v2.0.0 metaSearch capabilities & cross-site URL builder', () => {
    const caps = getMetaSearchCapabilities();
    assert(typeof caps.canCrossOriginMetaFetch === 'boolean' && typeof caps.isUserscript === 'boolean', 'Capabilities shape invalid');
    assert(getSecondaryAdapter(salidziniAdapter).id === 'kurpirkt', 'Secondary of Salidzini must be KurPirkt');
    assert(getSecondaryAdapter(kurpirktAdapter).id === 'salidzini', 'Secondary of KurPirkt must be Salidzini');

    const toKp = buildSecondarySearchUrl(salidziniAdapter, 'rtx 4070', 400);
    assert(toKp === 'https://www.kurpirkt.lv/cena.php?q=rtx%204070&p1=400', `Wrong Salidzini->KurPirkt URL: ${toKp}`);
    const toSal = buildSecondarySearchUrl(kurpirktAdapter, 'rtx 4070', 400);
    assert(toSal === 'https://www.salidzini.lv/cena?q=rtx%204070&cn=400', `Wrong KurPirkt->Salidzini URL: ${toSal}`);
  });

  test('v2.0.0 Audit P1 regression guards: sparkline inline sizing, Omnibus PVN0/base-price & cross-tab merge, metaSearch disjoint-SKU & cache reset, pinned isUsed/isVatZero', () => {
    // 1. P1-1: createSparklineNode sets explicit inline SVG style.width & style.height
    const sparkSeries = {
      historySkuKey: 'SPARK123',
      daysCount: 3,
      min30All: 100,
      max30All: 120,
      min30Trusted: 105,
      currentPrice: 100,
      isNewLow30d: true,
      isAboveMin30Pct: false,
      pointsAll: [
        { day: 20500, price: 120, shop: '1a.lv' },
        { day: 20501, price: 110, shop: 'dateks.lv' },
        { day: 20502, price: 100, shop: 'dateks.lv' },
      ],
      pointsTrusted: [
        { day: 20501, price: 110, shop: 'dateks.lv' },
        { day: 20502, price: 105, shop: 'dateks.lv' },
      ],
    };
    const sparkSvg = createSparklineNode(sparkSeries, { width: 82, height: 20 });
    assert(
      sparkSvg && sparkSvg.style.width === '82px' && sparkSvg.style.height === '20px',
      `Sparkline must set inline style width=82px height=20px, got w=${sparkSvg?.style?.width} h=${sparkSvg?.style?.height}`
    );

    // 2. P1-2: recordItemsToOmnibus skips isVatZero: true and blacklisted shops, and records base consumer price
    const today = getEpochDay();
    const todayTs = today * 86400000 + 43200000;
    try {
      resetOmnibusForTests();
      const skuTitle = 'Samsung 990 PRO 2TB NVMe SSD MZ-V9P2T0BW';
      const skuKey = getHistorySkuKeyForItem({ title: skuTitle, skus: ['MZ-V9P2T0BW'] });
      recordItemsToOmnibus(
        [
          makeItem(skuTitle, { id: 'pvn0_1', shop: 'b2b.lv', price: 110, isVatZero: true, skus: ['MZ-V9P2T0BW'] }),
          makeItem(skuTitle, { id: 'bl_1', shop: 'joom.com', price: 115, skus: ['MZ-V9P2T0BW'] }),
          makeItem(skuTitle, {
            id: 'ok_1',
            shop: 'dateks.lv',
            price: 150,
            deliveryCost: 12,
            serviceFee: 3,
            skus: ['MZ-V9P2T0BW'],
          }),
          makeItem('Only PVN0 Product SKUONLY01X', {
            id: 'pvn0_only',
            shop: 'b2b.lv',
            price: 80,
            isVatZero: true,
            skus: ['SKUONLY01X'],
          }),
          makeItem('Only Blacklisted Product SKUONLY02X', {
            id: 'bl_only',
            shop: 'joom.com',
            price: 85,
            skus: ['SKUONLY02X'],
          }),
        ],
        {
          trustedShops: ['dateks.lv'],
          blacklistedShops: ['joom.com'],
          includeDelivery: false,
          nowTs: todayTs,
        }
      );
      const omniSeries = getOmnibusSeries(skuKey, 150);
      assert(
        omniSeries && omniSeries.min30All === 150 && omniSeries.min30Trusted === 150,
        `Omnibus must skip PVN 0% & blacklisted shops and record base price 150, got ${JSON.stringify(omniSeries)}`
      );
      assert(getOmnibusSeries('SKUONLY01X', 80) === null, 'Pure PVN 0% SKU must not be recorded in Omnibus');
      assert(getOmnibusSeries('SKUONLY02X', 85) === null, 'Pure blacklisted-shop SKU must not be recorded in Omnibus');
    } finally {
      resetOmnibusForTests();
    }

    // 3. P1-3 + P2-1: mergeOmnibusStores unions Tab A (SKU_A) + Tab B (SKU_B) and clamps/drops tampered future days > today + 1
    const tabA = {
      v: 1,
      shops: ['dateks.lv'],
      skus: {
        SKU_A: { l: today, p: [[today - 2, 19900, 0, 19900, 0], [2, 18900, 0, 18900, 0]] },
      },
    };
    const tabB = {
      v: 1,
      shops: ['1a.lv'],
      skus: {
        SKU_B: { l: today, p: [[today - 1, 24900, 0, 0, -1], [1, 23900, 0, 0, -1]] },
        SKU_FUTURE: { l: today + 120, p: [[today + 120, 9900, 0, 0, -1]] },
      },
    };
    const mergedOmni = mergeOmnibusStores(tabA, tabB, today, new Set(['SKU_A']));
    assert(
      mergedOmni &&
        mergedOmni.skus?.SKU_A?.p?.length === 2 &&
        mergedOmni.skus?.SKU_B?.p?.length === 2,
      `mergeOmnibusStores must union SKU_A and SKU_B without loss, got keys=${JSON.stringify(Object.keys(mergedOmni?.skus || {}))}`
    );
    assert(
      Array.isArray(mergedOmni.shops) &&
        mergedOmni.shops.includes('dateks.lv') &&
        mergedOmni.shops.includes('1a.lv'),
      `mergeOmnibusStores must preserve shops from both tabs, got ${JSON.stringify(mergedOmni.shops)}`
    );
    for (const [k, entry] of Object.entries(mergedOmni.skus || {})) {
      assert(entry.l <= today + 1, `mergeOmnibusStores left future entry.l for ${k}: ${entry.l} > ${today + 1}`);
      let dAcc = 0;
      for (let i = 0; i < (entry.p || []).length; i++) {
        dAcc = i === 0 ? entry.p[i][0] : dAcc + entry.p[i][0];
        assert(dAcc <= today + 1, `mergeOmnibusStores left tampered future day for ${k}: ${dAcc} > ${today + 1}`);
      }
    }

    // 4. P1-7a: mergeCrossSiteOffers must NOT merge same-shop same-price items with disjoint Apple SKUs
    const disjointMerged = mergeCrossSiteOffers(
      [
        makeItem('Apple iPhone 14 Pro 128GB Space Black MQ083HX/A', {
          id: 'disjoint_a',
          source: 'salidzini',
          shop: 'dateks.lv',
          price: 999,
          skus: ['MQ083HX/A'],
        }),
      ],
      [
        makeItem('Apple iPhone 14 Pro 128GB Space Black MQ093HX/A', {
          id: 'disjoint_b',
          source: 'kurpirkt',
          shop: 'dateks.lv',
          price: 999,
          skus: ['MQ093HX/A'],
        }),
      ]
    );
    assert(
      disjointMerged.length === 2,
      `Disjoint Apple SKUs MQ083HX/A vs MQ093HX/A must NOT merge, got len=${disjointMerged.length}`
    );

    // 5. P1-7b: mergeCrossSiteOffers resets _indexed/_dedupKey/_entityKey & updates source to winning offer
    const priIndexed = makeItem('Samsung 990 PRO 2TB NVMe SSD MZ-V9P2T0BW', {
      id: 'idx_pri',
      source: 'salidzini',
      shop: 'dateks.lv',
      price: 155,
      skus: ['MZ-V9P2T0BW'],
      url: 'https://www.salidzini.lv/click?id=101',
    });
    priIndexed._indexed = true;
    priIndexed._dedupKey = 'old';
    priIndexed._entityKey = '';
    const secCheaper = makeItem('Samsung 990 PRO 2TB NVMe SSD MZ-V9P2T0BW', {
      id: 'idx_sec',
      source: 'kurpirkt',
      shop: 'dateks.lv',
      price: 154,
      skus: ['MZ-V9P2T0BW'],
      url: 'https://www.kurpirkt.lv/out.php?pid=202',
    });
    const fusedRes = mergeCrossSiteOffers([priIndexed], [secCheaper]);
    assert(fusedRes.length === 1, `Expected 1 fused item, got ${fusedRes.length}`);
    const fusedItem = fusedRes[0];
    assert(fusedItem._indexed === false, `Expected _indexed === false after merge, got ${fusedItem._indexed}`);
    assert(fusedItem._dedupKey === undefined, `Expected _dedupKey === undefined after merge, got ${fusedItem._dedupKey}`);
    assert(fusedItem._entityKey === undefined, `Expected _entityKey === undefined after merge, got ${fusedItem._entityKey}`);
    assert(
      fusedItem.source === 'kurpirkt' && fusedItem.price === 154,
      `Expected winning source=kurpirkt & price=154, got source=${fusedItem.source} price=${fusedItem.price}`
    );

    // 6. P2-3: mergeSettings preserves isUsed & isVatZero on pinnedItems
    const pinMig = mergeSettings({
      pinnedItems: [{ id: 'u1', title: 'Used Phone', price: 200, isUsed: true, isVatZero: true }],
    });
    assert(
      pinMig.pinnedItems.length === 1 &&
        pinMig.pinnedItems[0].isUsed === true &&
        pinMig.pinnedItems[0].isVatZero === true,
      `Pinned item must preserve isUsed & isVatZero: ${JSON.stringify(pinMig.pinnedItems[0])}`
    );
  });

  test('v2.0.1 Firefox Xray Vision guard: bypasses navigator.locks in Firefox content script sandbox & detects Xray errors', () => {
    assert(isXrayLockError(new Error('Permission denied to access property "then"')) === true, 'Must detect Firefox Xray .then error');
    assert(isXrayLockError({ name: 'SecurityError', message: 'blocked' }) === true, 'Must detect SecurityError');
    assert(isXrayLockError(new Error('HTTP 500')) === false, 'Must not flag regular HTTP errors as Xray');

    // Simulate Firefox WebExtension content script sandbox (exportFunction global present)
    const hadExportFn = 'exportFunction' in globalThis;
    const prevExportFn = globalThis.exportFunction;
    try {
      globalThis.exportFunction = () => {};
      assert(isFirefoxContentSandbox() === true, 'exportFunction presence must identify Firefox content sandbox');
      assert(shouldUseWebLocks() === false, 'shouldUseWebLocks() must return false in Firefox content sandbox');
    } finally {
      if (hadExportFn) globalThis.exportFunction = prevExportFn;
      else delete globalThis.exportFunction;
    }
  });

  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass);
  return { total: results.length, passed, failed, results };
}
