// Comprehensive unit test suite for LV Price Pro search engine, tokenizer, operators & filter pipeline

import { kurpirktAdapter } from '../src/adapters/kurpirkt.js';
import { salidziniAdapter } from '../src/adapters/salidzini.js';
import { applyPipeline, isLikelyAccessory } from '../src/core/filterEngine.js';
import { evaluateQuery, extractMinPriceFromQuery, extractUpstreamQuery, parseQuery } from '../src/core/queryParser.js';
import { isChallengeDocument } from '../src/core/safety.js';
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
      id: extra.id || title.slice(0, 16),
      source: extra.source || 'salidzini',
      title,
      shop: extra.shop || 'dateks.lv',
      price: extra.price ?? 200,
      deliveryCost: extra.deliveryCost ?? null,
      category: extra.category || '',
      rating: extra.rating ?? 4.5,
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

  test('Slash RAM/ROM pattern: 8/256GB matches 8gb and 256gb', () => {
    const item = makeItem('Samsung Galaxy S24 5G,8/256GB,Black(SM-S921B)');
    assert(evaluateQuery(parseQuery('8 gb 256 gb'), item), 'Should match 8 gb 256 gb');
    assert(evaluateQuery(parseQuery('8gb 256gb'), item), 'Should match 8gb 256gb');
    assert(evaluateQuery(parseQuery('s24 sm-s921b'), item), 'Should match model + SKU');
    assert(!evaluateQuery(parseQuery('12 gb'), item), 'Must NOT match 12 gb');
  });

  test('No false positive on 8-core 512GB when searching 8 gb', () => {
    const item = makeItem('Lenovo Laptop 8 Core CPU 512GB SSD');
    assert(!evaluateQuery(parseQuery('8 gb'), item), '8 gb must NOT match 8 Core ... 512GB');
    assert(evaluateQuery(parseQuery('512 gb'), item), '512 gb MUST match 512GB');
  });

  test('Decimal preservation: 3.5mm and 3,5mm do not split falsely', () => {
    const item = makeItem('Audio Cable 3,5mm Jack 2,0m');
    assert(evaluateQuery(parseQuery('3.5mm'), item), '3.5mm matches 3,5mm');
    assert(evaluateQuery(parseQuery('3.5 mm'), item), '3.5 mm matches 3,5mm');
    assert(evaluateQuery(parseQuery('2.0m'), item), '2.0m matches 2,0m');
    const unrelated = makeItem('3 years warranty 5mm screw');
    assert(!evaluateQuery(parseQuery('3.5mm'), unrelated), '3.5mm must NOT match 3 ... 5mm');
  });

  test('Hyphenated GPU model: ASUS ROG-STRIX-RTX4070-O12G-GAMING', () => {
    const item = makeItem('ASUS ROG-STRIX-RTX4070-O12G-GAMING');
    assert(evaluateQuery(parseQuery('rtx 4070'), item), 'rtx 4070 matches RTX4070');
    assert(evaluateQuery(parseQuery('rtx4070'), item), 'rtx4070 matches RTX4070');
    assert(evaluateQuery(parseQuery('rog strix'), item), 'rog strix matches ROG-STRIX');
  });

  test('Google operators: quotes, negation, OR, grouping, price, shop, regex', () => {
    const a = makeItem('Kingston Fury Beast DDR5 6000MHz CL36', { shop: 'dateks.lv', price: 240, rating: 4.8 });
    const b = makeItem('Kingston Fury Beast DDR5 5600MHz SODIMM', { shop: 'joom.com', price: 180, rating: 2.0 });
    const c = makeItem('Corsair Vengeance DDR5 6000MHz CL30', { shop: '1a.lv', price: 290, rating: 4.2 });

    const q = parseQuery('(6000 | 5600) -sodimm price:200..300 -shop:joom rating>=4');
    assert(evaluateQuery(q, a), 'Item A should pass');
    assert(!evaluateQuery(q, b), 'Item B should fail (sodimm, price, joom, rating)');
    assert(evaluateQuery(q, c), 'Item C should pass');

    assert(evaluateQuery(parseQuery('"fury beast"'), a), 'Exact phrase matches');
    assert(!evaluateQuery(parseQuery('"beast fury"'), a), 'Reversed exact phrase must fail');
    assert(evaluateQuery(parseQuery('/cl3[0-6]/i'), a), 'Regex matches CL36');
    assert(evaluateQuery(parseQuery('/cl3[0-6]/i'), c), 'Regex matches CL30');
    assert(!evaluateQuery(parseQuery('/cl3[0-2]/i'), a), 'Regex CL30-32 rejects CL36');
  });

  test('Latvian diacritics & tech synonyms (USB-C / Type-C, 1TB / 1000GB)', () => {
    const item = makeItem('Aizsargvāciņš un kabelis Type-C 1000GB SSD');
    assert(evaluateQuery(parseQuery('vacins'), item) || evaluateQuery(parseQuery('aizsargvacins'), item), 'Diacritics normalized');
    assert(evaluateQuery(parseQuery('usb-c'), item), 'usb-c matches Type-C');
    assert(evaluateQuery(parseQuery('1tb'), item), '1tb matches 1000GB');
  });

  test('KurPirkt category pollution bug prevented: DDR4 item in DDR5 category rejected by ddr5 filter', () => {
    const ddr4Item = makeItem('Kingston DDR4 - 16GB - 3600 - CL - 17 Beast Dual Kit', {
      category: 'Atmiņa DIMM, DDR2, DDR3, DDR4, DDR5',
    });
    const res = applyPipeline([ddr4Item], { localQuery: 'ddr5', hideSponsored: false, blacklistedShops: [] });
    assert(res.items.length === 0, 'DDR4 title must NOT match ddr5 just because category mentions DDR5');
  });

  test('Upstream query extraction strips operators cleanly', () => {
    const up = extractUpstreamQuery('rtx 4070 -super -(ti | laptop) "12gb" price:400..700 -shop:joom /asus/i');
    assert(up === 'rtx 4070 12gb', `Expected "rtx 4070 12gb", got "${up}"`);
  });

  test('Smart query variants generation', () => {
    const v1 = generateQueryVariants('kingston 16gb ddr5');
    assert(v1.includes('kingston 16 gb ddr5'), `Expected split variant in ${JSON.stringify(v1)}`);
    const v2 = generateQueryVariants('rtx 4070');
    assert(v2.includes('rtx4070'), `Expected joined variant in ${JSON.stringify(v2)}`);
  });

  test('SKU extraction skips specs and finds real part numbers', () => {
    const skus1 = extractSkus('Kingston Fury Beast 16GB DDR5 6000MHz CL36 KF560C36BBEAK2-16');
    assert(skus1.includes('KF560C36BBEAK2-16'), `Expected KF560C36BBEAK2-16, got ${JSON.stringify(skus1)}`);
    assert(!skus1.includes('6000MHz') && !skus1.includes('16GB'), 'Should skip specs');
    const skus2 = extractSkus('Samsung Galaxy S24 5G 256GB (SM-S921B)');
    assert(skus2.includes('SM-S921B'), `Expected SM-S921B, got ${JSON.stringify(skus2)}`);
    const skus3 = extractSkus('Apple iPhone 15, 6/128GB, Black (MTP03PX/A)');
    assert(skus3.includes('MTP03PX/A'), `Expected MTP03PX/A, got ${JSON.stringify(skus3)}`);
  });

  test('Pipeline: blacklist, dedup, maxPerShop, delivery price, histogram outlier cut', () => {
    const items = [
      makeItem('iPhone 15 Case Silicone', { id: '1', shop: 'joom.com', price: 4 }),
      makeItem('iPhone 15 Glass', { id: '2', shop: 'case.lv', price: 5 }),
      makeItem('iPhone 15 128GB Black', { id: '3', shop: 'dateks.lv', price: 699, deliveryCost: 5 }),
      makeItem('iPhone 15 128GB Black', { id: '4', shop: 'dateks.lv', price: 699, deliveryCost: 5 }), // exact dup
      makeItem('iPhone 15 128GB Blue', { id: '5', shop: 'dateks.lv', price: 705, deliveryCost: 5 }),
      makeItem('iPhone 15 128GB Pink', { id: '6', shop: 'dateks.lv', price: 710, deliveryCost: 5 }),
      makeItem('iPhone 15 128GB Green', { id: '7', shop: '1a.lv', price: 702, deliveryCost: 0 }),
      makeItem('iPhone 15 256GB Black', { id: '8', shop: '220.lv', price: 799, deliveryCost: 2.5 }),
      makeItem('iPhone 15 256GB Blue', { id: '9', shop: 'rdveikals.lv', price: 805, deliveryCost: 0 }),
      makeItem('iPhone 15 512GB Black', { id: '10', shop: 'euronics.lv', price: 950, deliveryCost: 0 }),
    ];

    const res = applyPipeline(items, {
      blacklistedShops: ['joom.com'],
      deduplicate: true,
      maxPerShop: 1,
      includeDeliveryInPrice: true,
      sortBy: 'price_asc',
    });

    assert(res.stats.blacklistedCount === 1, `Expected 1 blacklisted, got ${res.stats.blacklistedCount}`);
    assert(res.stats.duplicatesRemoved === 1, `Expected 1 deduped, got ${res.stats.duplicatesRemoved}`);
    assert(res.stats.collapsedByShopLimit === 2, `Expected 2 collapsed from dateks.lv, got ${res.stats.collapsedByShopLimit}`);
    // 1a.lv (702 + 0 = 702) should beat dateks.lv (699 + 5 = 704) when delivery is included!
    const phones = res.items.filter((i) => i.price > 100);
    assert(phones[0].shop === '1a.lv', `Expected 1a.lv (702€) before dateks.lv (704€), got ${phones[0].shop}`);
    assert(res.histogram.suggestedMin != null && res.histogram.suggestedMin > 50, `Expected outlier cut >50€, got ${res.histogram.suggestedMin}`);
  });

  test('Salidzini live HTML parser: regular, Reklama, PVN 0%, loyalty, delivery, rating, pagination', () => {
    const html = `<!doctype html><html><body><main>
      <div class="search-stats"><div><span><b>447</b> preces</span><span><b>57</b> veikalos</span></div></div>
      <article>
        <a class="shop" href="/veikals/m79.lv" style="--shop-logo:url('/img/shop/m79.lv.jpg?v=1')">
          <strong>m79.lv</strong><span class="rating-45">15K</span>
        </a>
        <a class="product recommended" href="/re13kred?t=2&amp;id=6529243879">
          <img class="main" src="https://static.salidzini.lv/item_image.jpg?w=360&amp;h=360&amp;d=https%3A%2F%2Fpictures.m79.lv%2Forig.webp">
          <div style="background-color:green">Reklama</div>
          <h2><b>Kingston 16 GB DDR 5</b> 6000 MHz KF560C36BBEAK2-16</h2>
          <span>Operatīvā atmiņa (RAM)</span>
          <data>406,00 €</data>
          <div class="delivery"><span class="fa-solid fa-circle-check delivery-medium"></span><i class="fa-solid fa-truck" title="Piegāde: 6 darba dienas 1,8€"></i>6d 1,8€<i class="fa-solid fa-box" title="Noliktavā: 20+"></i> 20+</div>
        </a>
      </article>
      <article>
        <a class="shop" href="/veikals/220.lv" style="--shop-logo:url('/img/shop/220.lv.jpg?v=1')">
          <strong>220.lv</strong><span class="rating-4">9.3K</span>
        </a>
        <a class="product recommended" href="/click.php?itemid=95712851653&amp;q=kingston">
          <img class="main" src="https://static.salidzini.lv/img/17/3c/360/95712851653/ram.webp">
          <h2>Operatīvā atmiņa (RAM) KINGSTON 16GB DDR5 5600MT/s KCP556SS8-16</h2>
          <span>Operatīvā atmiņa (RAM)</span>
          <data>347,59 €<span title="Lojalitātes pircēju cena"><img alt="loyalty star"></span></data>
          <div class="delivery"><span class="delivery-fast"></span><i class="fa-solid fa-truck" title="Piegāde: 2,5€"></i>2,5€<i class="fa-solid fa-box" title="Noliktavā: 20+"></i> 20+</div>
        </a>
      </article>
      <div class="paging">
        <a href="/kingston-16gb-ddr5?offset=38" class="page">2</a>
        <div><span>Rezultāti: 1 - 38 no 447</span><span>(12 lapas)</span></div>
      </div>
    </main></body></html>`;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const parsed = salidziniAdapter.parseDocument(doc, 'https://www.salidzini.lv/kingston-16gb-ddr5');
    assert(parsed.items.length === 2, `Expected 2 items, got ${parsed.items.length}`);
    assert(parsed.totalItems === 447 && parsed.totalPages === 12, `Pagination mismatch: ${parsed.totalItems}/${parsed.totalPages}`);
    const ad = parsed.items[0];
    assert(ad.isSponsored === true, 'First card should be Reklama');
    assert(ad.rating === 4.5 && ad.reviews === '15K', `Bad rating: ${ad.rating}/${ad.reviews}`);
    assert(ad.fullImage === 'https://pictures.m79.lv/orig.webp', `Expected decoded high-res URL, got ${ad.fullImage}`);
    assert(ad.deliveryCost === 1.8 && ad.deliveryDays === 6 && ad.inStock === true, 'Delivery parse mismatch');
    const org = parsed.items[1];
    assert(org.isSponsored === false && org.price === 347.59, `Organic item mismatch: ${org.price}`);
    assert(org.deliverySpeed === 'fast' && org.deliveryCost === 2.5, 'Fast delivery mismatch');
    assert(org.badges.some((b) => b.label === 'Lojalitātes'), 'Expected Loyalty badge');
    assert(org.skus.includes('KCP556SS8-16'), `Expected SKU KCP556SS8-16, got ${org.skus}`);
  });

  test('KurPirkt live HTML parser: regular, Ieskaties promo, Lietots used, stock, delivery, pagination', () => {
    const html = `<!doctype html><html><body>
      <div class="main_container">
        <div id="head_resultcount">Atrastas: <span itemprop="offerCount">817</span> preces <b>50</b> veikalos Cena no <b><span itemprop="lowPrice">225.00</span> €</b> līdz <b><span itemprop="highPrice">2492.00</span> €</b></div>
        <div class="precebloks">
          <div><img src="/img/ieskaties2.png"></div>
          <div class="oneproduct regularblock" style="background:#fffff8;">
            <a target="_blank" href="/out.php?pid=1683620914&amp;cid=5388&amp;q=kingston">
              <div class="title"><h2>Kingston Fury Beast DDR5 16 GB</h2></div>
              <div class="path">Operatīvā atmiņa (RAM)</div>
              <div class="image"><img src="/i/2245/4/img.jpg" class="resimg campaignimage"></div>
            </a>
            <div class="shop">
              <div class="campaignname"><a href="/out.php?pid=1683620914">kSenukai.lv </a></div>
            </div>
            <div class="campaignprice">3099.00 €*</div>
          </div>
        </div>
        <div class="precebloks" itemprop="offers" itemscope itemtype="http://schema.org/Offer">
          <div class="oneproduct regularblock">
            <a target="_blank" href="/out.php?pid=1683167973&amp;sid=2808&amp;q=kingston">
              <div class="title"><h2><span style="color:#dd0000">Lietots</span> Kingston DDR4 - 16GB - 3600</h2></div>
              <div class="path">Atmiņa DIMM, DDR2, DDR3, DDR4, DDR5</div>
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
      <div class="paging"><a href="/cena.php?q=kingston&amp;page=2">2</a><font>1 - 38 , kopā: 817</font><font>(21 lapas)</font></div>
    </body></html>`;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const parsed = kurpirktAdapter.parseDocument(doc, 'https://www.kurpirkt.lv/cena.php?q=kingston');
    assert(parsed.items.length === 2, `Expected 2 items, got ${parsed.items.length}`);
    assert(parsed.totalItems === 817 && parsed.totalPages === 21, `Pagination mismatch: ${parsed.totalItems}/${parsed.totalPages}`);
    assert(parsed.siteLowPrice === 225 && parsed.siteHighPrice === 2492, `Site price bounds mismatch: ${parsed.siteLowPrice}/${parsed.siteHighPrice}`);
    assert(parsed.items[0].isSponsored === true && parsed.items[0].shop === 'kSenukai.lv' && parsed.items[0].price === 3099, 'Promo parse mismatch');
    const reg = parsed.items[1];
    assert(reg.isSponsored === false && reg.isUsed === true && reg.price === 195.99, 'Regular/used parse mismatch');
    assert(reg.shop === 'Electrobase.lv' && reg.inStock === true && reg.deliveryCost === 2.5, 'Shop/stock/delivery mismatch');
  });

  test('Server min price extraction from query operators', () => {
    assert(extractMinPriceFromQuery('iphone 18 price:500..2000') === 500, 'Should extract 500 from price:500..2000');
    assert(extractMinPriceFromQuery('iphone 18 >800 -case') === 800, 'Should extract 800 from >800');
    assert(extractMinPriceFromQuery('iphone 18 <300') === null, 'Upper bound only should return null');
    assert(extractMinPriceFromQuery('iphone 18 -price:500..900') === null, 'Negated price range should return null');
  });

  test('Cloudflare / CAPTCHA challenge pages are NEVER hidden by adapters or safety guard', () => {
    const cfHtml = `<!doctype html><html><head><title>Just a moment...</title></head><body><div id="challenge-running">Verify you are human</div><div class="cf-turnstile"></div></body></html>`;
    const cfDoc = new DOMParser().parseFromString(cfHtml, 'text/html');
    assert(isChallengeDocument(cfDoc) === true, 'Cloudflare page MUST be detected as challenge');
    assert(
      kurpirktAdapter.detectPageType(cfDoc, new URL('https://www.kurpirkt.lv/cena.php?q=iphone+17')) === 'other',
      'KurPirkt adapter MUST return other on Cloudflare page at /cena.php'
    );
    assert(
      salidziniAdapter.detectPageType(cfDoc, new URL('https://www.salidzini.lv/iphone-17')) === 'other',
      'Salidzini adapter MUST return other on Cloudflare page'
    );
    const normalHtml = `<!doctype html><html><head><title>iPhone 17 - KurPirkt.lv</title></head><body><form id="headsearchform"><input id="q"></form><div class="main_container"></div></body></html>`;
    const normalDoc = new DOMParser().parseFromString(normalHtml, 'text/html');
    assert(isChallengeDocument(normalDoc) === false, 'Normal site page must NOT trigger challenge guard');
  });

  test('4-layer accessory detector catches all real iPhone 18 accessories without false positives on real phones/specs', () => {
    const realProducts = [
      makeItem('Mobilais telefons Apple iPhone 18 Pro MJRT4HX/A, 256 GB, glacier krās', { category: 'Mobilie telefoni un aksesuāri > Viedtālruņi > Apple' }),
      makeItem('Apple iPhone 18 Pro Max, 2 TB, sudraba - Viedtālruņis, MJY34HX/A', { category: 'Mobilie telefoni « Komunikācijas' }),
      makeItem('Apple iPhone 18 Pro 12GB RAM 256GB Glacier EU', { category: '' }),
      makeItem('Samsung Galaxy S24 5G, 8/256GB, Black (SM-S921B)', { category: 'Viedtālruņi' }),
      makeItem('Kingston FURY Beast 16GB(2x8GB)/DDR5/6000MHz/CL36', { category: 'Operatīvā atmiņa (RAM)' }),
    ];
    for (const p of realProducts) {
      assert(!isLikelyAccessory(p, 'iphone 18'), `False positive on real product: ${p.title}`);
    }

    const realAccessories = [
      makeItem('TFO Rūdīts 2,5D stikls iPhone 16 Pro / 17 / 17 Pro / 18 / 18 Pro'),
      makeItem('Tech-Protect Basicmag Magsafe iPhone 17 Pro / 18 Pro matte light blue'),
      makeItem('TECH-PROTECT MAGPEAK MAGSAFE CC IPHONE 17 PRO MAX / 18 PRO MA'),
      makeItem('Tech-Protect Magmat Magsafe CC do iPhone 17 Pro Max / 18 Pro Max light blue/clear'),
      makeItem('Crong Privacy 3D Armour Glass iPhone 18 Pro Max'),
      makeItem('Arc Pulse - titanový ochranný rám na iPhone 18 Pro, onyxově černý'),
      makeItem('Aizsargvāciņš Arc Pulse Titanium iPhone 18 Pro Onyx Black'),
      makeItem('Apple iPhone 18 Pro OLED displejs ar skārienjūtīgo paneli ServicePack'),
      makeItem('Random Brand Item iPhone 18', { category: 'Vāciņi « Aksesuāri « Telefoni' }),
    ];
    for (const a of realAccessories) {
      assert(isLikelyAccessory(a, 'iphone 18'), `Missed real accessory: ${a.title}`);
    }

    // Safety: if user explicitly searches "tech-protect", do NOT hide Tech-Protect items!
    assert(
      !isLikelyAccessory(makeItem('Tech-Protect Basicmag Magsafe iPhone 18 Pro matte blue'), 'tech-protect iphone 18'),
      'Explicitly searched accessory brand must NOT be hidden'
    );

    // Custom user stopword/brand works cleanly through applyPipeline
    const customItem = makeItem('UltraSlim XYZMag iPhone 18 Pro Clear', { price: 14 });
    const res = applyPipeline([customItem], {
      baseQuery: 'iphone 18',
      hideAccessories: true,
      blacklistedShops: [],
      accessoryStopwords: ['ultraslim'],
      accessoryBrands: [],
    });
    assert(res.items.length === 0, 'Custom user stopword should filter out item');
  });

  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass);
  return { total: results.length, passed, failed, results };
}
