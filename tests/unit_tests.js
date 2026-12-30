// Comprehensive 26-test V8 unit suite covering tokenizer, operators, parsers,
// security/ReDoS/storage hardening, Cloudflare safety, and real iPhone 18 listings.

import { kurpirktAdapter } from '../src/adapters/kurpirkt.js';
import { parseEuroNumber, salidziniAdapter } from '../src/adapters/salidzini.js';
import { applyPipeline, buildPriceHistogram, isLikelyAccessory } from '../src/core/filterEngine.js';
import {
  evaluateQuery,
  extractMinPriceFromQuery,
  extractUpstreamQuery,
  isSafeRegexPattern,
  parseQuery,
} from '../src/core/queryParser.js';
import { isChallengeDocument } from '../src/core/safety.js';
import { mergeSettings } from '../src/core/storage.js';
import { buildSearchIndex, extractSkus, generateQueryVariants } from '../src/core/tokenizer.js';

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
      price: extra.price ?? 200,
      deliveryCost: extra.deliveryCost ?? null,
      category: extra.category || '',
      rating: extra.rating !== undefined ? extra.rating : 4.5,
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

    // v1.1 -> v1.2 migration merges new stopwords/brands without dropping user custom words
    const migrated = mergeSettings({
      rulesVersion: 1,
      accessoryStopwords: ['customword', 'vacin*'],
      accessoryBrands: ['custombrand'],
    });
    assert(migrated.accessoryStopwords.includes('stikl*'), 'v1.2 migration must add stikl*');
    assert(migrated.accessoryStopwords.includes('customword'), 'v1.2 migration must preserve existing words');
    assert(migrated.accessoryBrands.includes('etteri') && migrated.accessoryBrands.includes('screenor'), 'v1.2 migration must add etteri & screenor');
    assert(migrated.accessoryPrepositions.includes('priekš') && migrated.accessoryCategories.includes('vacin*'), 'v1.2 migration populates prepositions & categories');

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

  test('Smart query variants generation', () => {
    const v1 = generateQueryVariants('kingston 16gb ddr5');
    assert(v1.includes('kingston 16 gb ddr5'), `Expected split variant in ${JSON.stringify(v1)}`);
    const v2 = generateQueryVariants('rtx 4070');
    assert(v2.includes('rtx4070'), `Expected joined variant in ${JSON.stringify(v2)}`);
  });

  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass);
  return { total: results.length, passed, failed, results };
}
