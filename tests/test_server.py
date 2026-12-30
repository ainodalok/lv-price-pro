#!/usr/bin/env python3
"""
Local test & visual preview server for LV Price Pro.
Serves:
  - /tests/unit_tests.html         -> Automated V8 unit test runner (all core + parser tests)
  - /kingston-16gb-ddr5            -> Realistic Salidzini.lv multi-page fixture (with ?offset=38 support!)
  - /cena.php?q=iphone+15          -> Realistic KurPirkt.lv multi-page fixture (with &page=2 support!)
  - /dist/chromium/content.js      -> Actual production extension bundle
"""

import http.server
import json
import socketserver
import sys
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import build

# Build fresh production bundle + unit test bundle on startup
build.build()


def build_unit_test_bundle() -> str:
    return build.bundle_entry("tests/unit_tests.js", base_dir=ROOT, export_global="__lvppUnitMod") + (
        "\nwindow.__runLvppUnitTests = function() { return window.__lvppUnitMod.runAllTests(); };\n"
    )


UNIT_BUNDLE = build_unit_test_bundle()

SVG_THUMB_RAM = (
    "data:image/svg+xml;utf8,"
    + urllib.parse.quote(
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320">'
        '<rect width="320" height="320" fill="#f8fafc"/>'
        '<rect x="30" y="105" width="260" height="100" rx="10" fill="#1e293b"/>'
        '<rect x="46" y="122" width="46" height="58" rx="4" fill="#334155"/>'
        '<rect x="104" y="122" width="46" height="58" rx="4" fill="#334155"/>'
        '<rect x="162" y="122" width="46" height="58" rx="4" fill="#334155"/>'
        '<rect x="220" y="122" width="54" height="58" rx="4" fill="#ef4444"/>'
        '<rect x="45" y="205" width="230" height="14" fill="#f59e0b"/>'
        '<text x="160" y="82" text-anchor="middle" font-family="sans-serif" font-weight="bold" font-size="22" fill="#0f172a">KINGSTON DDR5</text>'
        "</svg>"
    )
)

SVG_THUMB_PHONE = (
    "data:image/svg+xml;utf8,"
    + urllib.parse.quote(
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320">'
        '<rect width="320" height="320" fill="#f8fafc"/>'
        '<rect x="92" y="34" width="136" height="252" rx="22" fill="#0f172a"/>'
        '<rect x="102" y="48" width="116" height="224" rx="14" fill="#2563eb"/>'
        '<circle cx="132" cy="78" r="14" fill="#1e293b"/>'
        '<circle cx="132" cy="112" r="14" fill="#1e293b"/>'
        '<text x="160" y="195" text-anchor="middle" font-family="sans-serif" font-weight="bold" font-size="18" fill="#fff">iPhone 15</text>'
        "</svg>"
    )
)


def make_salidzini_page(offset: int) -> str:
    # Tuple: (shop, rat, rev, href, title, price, is_ad, rec, deliv, stock, speed, extra_opts)
    page1_items = [
        # 2 Reklama items
        ("m79.lv", "45", "15K", "/re13kred?t=2&id=1", "Kingston 16 GB DDR 5 6000 MHz CL36 KF560C36BBEAK2-16", "406,00 €", True, True, "6d 1,8€", "20+", "medium", {}),
        ("anete.lv", "3", "42", "/re99ad?t=2&id=2", "Anete Promo Kingston 16GB DDR5", "499,00 €", True, False, "", "", "", {}),
        # Marketplace / accessory items
        ("joom.com", "25", "110", "/click.php?itemid=101", "USB-C Cable for Kingston DDR5 Case Cover", "4,99 €", False, False, "", "", "", {}),
        ("joom.com", "25", "110", "/click.php?itemid=102", "Kingston DDR5 Sticker Heatsink Thermal Pad", "6,50 €", False, False, "", "", "", {}),
        ("maxtrade.lv", "3", "42", "/click.php?itemid=103", "Kingston Fury 16GB DDR5 Promo Offer", "229,00 €", False, False, "", "", "", {"vat_zero": True}),
        # Real LV shop items with pickup (.fa-shop), free-shipping threshold, and unit price
        ("dateks.lv", "5", "8.4K", "/click.php?itemid=201", "Kingston FURY Beast 16GB(2x8GB)/DDR5/6000MHz/CL36 KF560C36BBEK2-16", "249,00 €", False, True, "1-2d 3,5€", "15+", "fast", {"truck_title": "Piegāde: 3.50€, bezmaksas virs 50€", "pickup": "1d 0€"}),
        ("dateks.lv", "5", "8.4K", "/click.php?itemid=202", "Kingston FURY Beast RGB 16GB(2x8GB)/DDR5/6000MHz/CL36 KF560C36BBEAK2-16", "265,00 €", False, True, "1d 3,5€", "8", "fast", {"pickup": "1d 0€"}),
        ("1a.lv", "45", "12K", "/click.php?itemid=203", "Operatīvā atmiņa Kingston Fury Beast, 16GB, DDR5, 5600MHz, CL36", "242,90 €", False, True, "2d 0€", "20+", "fast", {"pickup": "2d 0€"}),
        ("220.lv", "4", "9.3K", "/click.php?itemid=204", "Kingston 16GB DDR5 5600MT/s SODIMM KCP556SS8-16", "219,50 €", False, True, "2d 2,5€", "10+", "medium", {}),
        ("rdveikals.lv", "45", "6.1K", "/click.php?itemid=205", "Kingston ValueRAM 16GB DDR5 5200MHz CL42 KVR52U42BS8-16", "231,00 €", False, False, "2d 2,99€", "5", "fast", {"pickup": "1d 0€"}),
        ("balticdata.lv", "45", "3.2K", "/click.php?itemid=206", "Kingston FURY Impact 16GB DDR5-6000 SODIMM Laptop", "258,00 €", False, True, "3d 4,0€", "4", "medium", {}),
        ("aio.lv", "4", "2.1K", "/click.php?itemid=207", "Kingston Fury Renegade 16GB/DDR5/6400MHz/CL32 KF564C32RS-16", "274,80 €", False, False, "4d 3,0€", "12", "medium", {"unit_price": "12,50 €/kg"}),
        ("euronics.lv", "45", "5.5K", "/click.php?itemid=208", "Kingston Fury Beast Black 16GB DDR5 6000MHz (KF560C30BB-16)", "254,00 €", False, True, "1d 0€", "20+", "fast", {"pickup": "šodien 0€"}),
    ]
    page2_items = [
        ("m79.lv", "45", "15K", "/click.php?itemid=301", "Kingston FURY Beast White 16GB/DDR5/6000MHz/CL30 KF560C30BWE-16", "259,90 €", False, True, "2d 1,8€", "20+", "fast", {}),
        ("oreol.eu", "45", "1.4K", "/click.php?itemid=302", "Kingston Fury Beast 16GB DDR5 5600MHz CL40", "238,50 €", False, False, "3d 3,5€", "6", "medium", {}),
        ("joom.com", "25", "110", "/click.php?itemid=303", "Joom Fake RGB RAM Cooler Cover", "8,99 €", False, False, "", "", "", {}),
        ("dateks.lv", "5", "8.4K", "/click.php?itemid=304", "Kingston FURY Beast EXPO 16GB DDR5 6000MHz CL30", "269,00 €", False, True, "1d 3,5€", "10", "fast", {"pickup": "1d 0€"}),
        ("capital.lv", "45", "1.9K", "/click.php?itemid=305", "Kingston Server Premier 16GB DDR5 4800MT/s ECC", "299,00 €", False, False, "2d 4,9€", "3", "medium", {}),
    ]
    rows = page1_items if offset == 0 else page2_items

    cards = []
    for shop, rat, rev, href, title, price, is_ad, rec, deliv, stock, speed, opts in rows:
        ad_div = '<div style="position:absolute;background-color:green;color:white;">Reklama</div>' if is_ad else ""
        rec_cls = " recommended" if rec else ""
        vat_html = " <span>PVN 0%</span>" if opts.get("vat_zero") else ""
        unit_html = f' <span class="unit-price">{opts["unit_price"]}</span>' if opts.get("unit_price") else ""
        deliv_html = ""
        if deliv or stock or opts.get("pickup"):
            sp_html = f'<span class="fa-solid fa-circle-check delivery-{speed}"></span>' if speed else ""
            truck_title = opts.get("truck_title", f"Piegāde: {deliv}")
            tr_html = f'<i class="fa-solid fa-truck" title="{truck_title}"></i>{deliv}' if deliv else ""
            pk_val = opts.get("pickup", "")
            pk_html = f'<i class="fa-solid fa-shop" title="Saņemšana veikalā: {pk_val}"></i>{pk_val}' if pk_val else ""
            st_html = f'<i class="fa-solid fa-box" title="Noliktavā: {stock}"></i> {stock}' if stock else ""
            deliv_html = f'<div class="delivery">{sp_html}{tr_html}{pk_html}{st_html}</div>'
        cards.append(f"""
        <article>
          <a class="shop" href="/veikals/{shop}"><strong>{shop}</strong><span class="rating-{rat}">{rev}</span></a>
          <a class="product{rec_cls}" href="{href}" target="_blank">
            <img class="main" src="{SVG_THUMB_RAM}" width="130" height="130" alt="">
            {ad_div}
            <h2>{title}</h2>
            <span>Operatīvā atmiņa (RAM)</span>
            <data>{price}{vat_html}{unit_html}</data>
            {deliv_html}
          </a>
        </article>""")

    return f"""<!doctype html>
<html lang="lv" data-lvpp-test-site="salidzini">
<head><meta charset="utf-8"><title>Kingston 16gb ddr5 — Salidzini Fixture</title></head>
<body>
  <header><form id="search_form" action="/cena" method="get"><input id="q" name="q" value="kingston 16gb ddr5"></form></header>
  <main>
    <div class="search-stats"><div><span><b>18</b> preces</span><span><b>11</b> veikalos</span></div></div>
    {''.join(cards)}
    <div class="related-search"><a href="/kingston-32gb-ddr5">kingston 32gb ddr5</a><a href="/ddr5-6000">ddr5 6000</a></div>
    <div class="paging">
      <a href="/kingston-16gb-ddr5" class="page">1</a>
      <a href="/kingston-16gb-ddr5?offset=38" class="page">2</a>
      <div><span>Rezultāti: 1 - 18 no 18</span><span>(2 lapas)</span></div>
    </div>
  </main>
  <script src="/dist/chromium/content.js"></script>
</body>
</html>"""


def make_kurpirkt_page(page: int) -> str:
    items = [
        # Promoted
        ("kSenukai.lv ", "799.00", "Apple iPhone 15 128GB Black", "Mobilie Telefoni", True, False, "", ""),
        # Cheap accessories (triggers histogram outlier cutter!)
        ("Joom.com", "3.50", "iPhone 15 Silicone Case Clear", "Aksesuāri", False, False, "", ""),
        ("Anete.lv", "5.90", "iPhone 15 Aizsargstikls Tempered Glass", "Aksesuāri", False, False, "", ""),
        ("CaseShop.lv", "7.99", "Silikona vāciņš iPhone 15 Melns", "Vāciņi", False, False, "Ir", "2.50€"),
        ("CableLV.lv", "9.50", "USB-C kabelis 2m priekš iPhone 15", "Kabeļi", False, False, "15", "1.99€"),
        # Real phones + used phone + DDR4 category test item
        ("Banknote.lv", "519.00", "Apple iPhone 15 128GB Black", "Mobilie Telefoni", False, True, "1", "3.00€"),
        ("Dateks.lv", "689.00", "Apple iPhone 15, 6/128GB, Black (MTP03PX/A)", "Mobilie Telefoni", False, False, "12", "3.50€"),
        ("1a.lv", "695.00", "Apple iPhone 15 128GB Blue MTP43PX/A", "Mobilie Telefoni", False, False, "20+", "0.00€"),
        ("220.lv", "702.50", "Apple iPhone 15 128GB Pink", "Mobilie Telefoni", False, False, "8", "2.50€"),
        ("RDVeikals.lv", "715.00", "Apple iPhone 15 128GB Green", "Mobilie Telefoni", False, False, "5", "2.99€"),
        ("Euronics.lv", "799.00", "Apple iPhone 15 256GB Black (MTP63PX/A)", "Mobilie Telefoni", False, False, "10", "0.00€"),
        ("Tet.lv", "819.00", "Apple iPhone 15 256GB Blue", "Mobilie Telefoni", False, False, "6", "0.00€"),
    ]
    cards = []
    for idx, (shop, price, title, cat, is_promo, is_used, stock, deliv) in enumerate(items, 1):
        pid = page * 1000 + idx
        used_span = '<span style="color:#dd0000">Lietots</span> ' if is_used else ""
        if is_promo:
            cards.append(f"""
            <div class="precebloks">
              <div><img src="/img/ieskaties2.png"></div>
              <div class="oneproduct regularblock" style="background:#fffff8;">
                <a target="_blank" href="/out.php?pid={pid}&amp;cid=5388&amp;q=iphone+15">
                  <div class="title"><h2>{title}</h2></div>
                  <div class="path">{cat}</div>
                  <div class="image"><img src="{SVG_THUMB_PHONE}" class="resimg campaignimage"></div>
                </a>
                <div class="shop"><div class="campaignname"><a href="/out.php?pid={pid}">{shop}</a></div></div>
                <div class="campaignprice">{price} €</div>
              </div>
            </div>""")
        else:
            st_html = f'<div class="stock">Noliktavā: <span>{stock}</span></div>' if stock else ""
            dl_html = f'<div class="delivery"><a href="#deliv">Piegāde no: <span>{deliv}</span></a></div>' if deliv else ""
            cards.append(f"""
            <div class="precebloks" itemprop="offers" itemscope itemtype="http://schema.org/Offer">
              <div class="oneproduct regularblock">
                <a target="_blank" href="/out.php?pid={pid}&amp;sid=100&amp;q=iphone+15">
                  <div class="title"><h2>{used_span}{title}</h2></div>
                  <div class="path">{cat}</div>
                  <div class="image"><img src="{SVG_THUMB_PHONE}" class="resimg"></div>
                </a>
                <div class="shop">
                  <div class="name"><a href="veikals.php?shop={shop}"><span itemprop="seller">{shop}</span></a></div>
                  {st_html}{dl_html}
                </div>
                <div class="price"><span itemprop="price">{price}</span> <span>€</span></div>
              </div>
            </div>""")

    return f"""<!doctype html>
<html lang="lv" data-lvpp-test-site="kurpirkt">
<head><meta charset="utf-8"><title>iPhone 15 — KurPirkt Fixture</title></head>
<body>
  <form id="headsearchform" action="/cena.php" method="GET"><input id="q" class="headsearchfield" name="q" value="iphone 15"></form>
  <div class="main_container">
    <div id="head_resultcount">Atrastas: <span itemprop="offerCount">24</span> preces <b>12</b> veikalos</div>
    {''.join(cards)}
  </div>
  <div class="paging"><a href="/cena.php?q=iphone+15&amp;page=2">2</a><font>1 - 12 , kopā: 24</font><font>(2 lapas)</font></div>
  <div class="othersearch"><a href="/cena.php?q=iphone+15+pro">iphone 15 pro</a></div>
  <script src="/dist/chromium/content.js"></script>
</body>
</html>"""


UNIT_HTML = """<!doctype html>
<html>
<head><meta charset="utf-8"><title>LV Price Pro Unit Tests</title>
<style>
  body { font-family: monospace; background: #0d1117; color: #e6edf3; padding: 20px; }
  .pass { color: #22c55e; }
  .fail { color: #ef4444; font-weight: bold; }
</style>
</head>
<body>
  <h1>LV Price Pro — Automated Unit Test Suite</h1>
  <pre id="summary">Running...</pre>
  <div id="list"></div>
  <script src="/tests/unit_tests_bundle.js"></script>
  <script>
    const res = window.__runLvppUnitTests();
    document.getElementById('summary').textContent = JSON.stringify({ total: res.total, passed: res.passed, failedCount: res.failed.length }, null, 2);
    document.getElementById('list').innerHTML = res.results.map(r =>
      `<div class="${r.pass ? 'pass' : 'fail'}">${r.pass ? 'PASS' : 'FAIL'}: ${r.name}${r.error ? ' -> ' + r.error : ''}</div>`
    ).join('');
  </script>
</body>
</html>"""


def make_kurpirkt_iphone18_page(page: int, p1: int) -> str:
    if p1 >= 200:
        items = [
            ("AiO.lv", "1501.49", "Apple iPhone 18 Pro 256GB Glacier viedtālrunis, MJRT4HX/A", "Mobilie Telefoni", True, False, "", ""),
            ("1a.lv", "1429.00", "Mobilais telefons Apple iPhone 18 Pro MJRT4HX/A, 256 GB, glacier", "Mobilie Telefoni", False, False, "20+", "0.00€"),
            ("220.lv", "1429.00", "Telefons Apple iPhone 18 Pro 256GB bordo - MJRR4HX/A", "Mobilie Telefoni", False, False, "10+", "2.50€"),
            ("Dateks.lv", "1536.69", "Apple iPhone 18 Pro, 256GB, Silver (MJRQ4ZD/A)", "Mobilie Telefoni", False, False, "5", "3.50€"),
            ("Euronics.lv", "1599.00", "Apple iPhone 18 Pro Max, 256 GB, melna (MJXN4HX/A)", "Mobilie Telefoni", False, False, "8", "0.00€"),
        ]
        total_pages = 1
    else:
        # Exact mirror of live kurpirkt.lv "iphone 18" page 1-2: 100% cheap glasses & cases!
        items = [
            ("AiO.lv", "1501.49", "Apple iPhone 18 Pro 256GB Glacier viedtālrunis, MJRT4HX/A", "Mobilie Telefoni", True, False, "", ""),
            ("Bigone.lv", "0.90", "TFO Rūdīts 2,5D stikls iPhone 16 Pro / 17 / 18 / 18 Pro", "Aksesuāri", False, False, "20+", "2.50€"),
            ("Bigone.lv", "1.40", "TFO Rūdīts 2,5D stikls iPhone 18 Pro Max", "Aksesuāri", False, False, "15", "2.50€"),
            ("Electrobase.lv", "12.71", "Tech-Protect Basicmag Magsafe Case iPhone 17 Pro / 18 Pro", "Vāciņi", False, False, "5", "2.50€"),
            ("Fotoaparatas.lt", "12.99", "Crong Privacy 3D Armour Glass iPhone 18 Pro Max", "", False, False, "", ""),
            ("Intop.lv", "13.31", "TECH-PROTECT MAGPEAK MAGSAFE CASE IPHONE 18 PRO MAX", "", False, False, "", ""),
        ]
        total_pages = 2

    cards = []
    for idx, (shop, price, title, cat, is_promo, is_used, stock, deliv) in enumerate(items, 1):
        pid = (p1 + 1) * 10000 + page * 100 + idx
        if is_promo:
            cards.append(f"""
            <div class="precebloks">
              <div><img src="/img/ieskaties2.png"></div>
              <div class="oneproduct regularblock" style="background:#fffff8;">
                <a target="_blank" href="/out.php?pid={pid}&amp;cid=5388&amp;q=iphone+18">
                  <div class="title"><h2>{title}</h2></div>
                  <div class="path">{cat}</div>
                  <div class="image"><img src="{SVG_THUMB_PHONE}" class="resimg campaignimage"></div>
                </a>
                <div class="shop"><div class="campaignname"><a href="/out.php?pid={pid}">{shop}</a></div></div>
                <div class="campaignprice">{price} €</div>
              </div>
            </div>""")
        else:
            st_html = f'<div class="stock">Noliktavā: <span>{stock}</span></div>' if stock else ""
            dl_html = f'<div class="delivery"><a href="#deliv">Piegāde no: <span>{deliv}</span></a></div>' if deliv else ""
            cards.append(f"""
            <div class="precebloks" itemprop="offers" itemscope itemtype="http://schema.org/Offer">
              <div class="oneproduct regularblock">
                <a target="_blank" href="/out.php?pid={pid}&amp;sid=100&amp;q=iphone+18">
                  <div class="title"><h2>{title}</h2></div>
                  <div class="path">{cat}</div>
                  <div class="image"><img src="{SVG_THUMB_PHONE}" class="resimg"></div>
                </a>
                <div class="shop">
                  <div class="name"><a href="veikals.php?shop={shop}"><span itemprop="seller">{shop}</span></a></div>
                  {st_html}{dl_html}
                </div>
                <div class="price"><span itemprop="price">{price}</span> <span>€</span></div>
              </div>
            </div>""")

    return f"""<!doctype html>
<html lang="lv" data-lvpp-test-site="kurpirkt">
<head><meta charset="utf-8"><title>iPhone 18 — KurPirkt Junk-Wall Fixture</title></head>
<body>
  <form id="headsearchform" action="/cena.php" method="GET"><input id="q" class="headsearchfield" name="q" value="iphone 18"></form>
  <div class="main_container">
    <div id="head_resultcount">Atrastas: <span itemprop="offerCount">2400</span> preces <b>98</b> veikalos Cena no <b><span itemprop="lowPrice">225.00</span> €</b> līdz <b><span itemprop="highPrice">2492.00</span> €</b></div>
    {''.join(cards)}
  </div>
  <div class="paging"><font>1 - 38 , kopā: 1000</font><font>({total_pages} lapas)</font></div>
  <script src="/dist/chromium/content.js"></script>
</body>
</html>"""


def make_kurpirkt_cftest_page(page: int, total_pages: int = 10, frame_deny: bool = False) -> str:
    extra_qs = "&amp;frame_deny=1" if frame_deny else ""
    cards = []
    for idx in range(1, 4):
        pid = 90000 + page * 100 + idx
        price = f"{100 + page * 10 + idx}.00"
        title = f"Test Phone Page {page} Model #{idx} 256GB"
        shop = ["Dateks.lv", "1a.lv", "220.lv"][idx - 1]
        cards.append(f"""
        <div class="precebloks" itemprop="offers" itemscope itemtype="http://schema.org/Offer">
          <div class="oneproduct regularblock">
            <a target="_blank" href="/out.php?pid={pid}&amp;sid=100&amp;q=cf+test">
              <div class="title"><h2>{title}</h2></div>
              <div class="path">Mobilie Telefoni</div>
              <div class="image"><img src="{SVG_THUMB_PHONE}" class="resimg"></div>
            </a>
            <div class="shop">
              <div class="name"><a href="veikals.php?shop={shop}"><span itemprop="seller">{shop}</span></a></div>
              <div class="stock">Noliktavā: <span>5</span></div>
              <div class="delivery"><a href="#deliv">Piegāde no: <span>2.50€</span></a></div>
            </div>
            <div class="price"><span itemprop="price">{price}</span> <span>€</span></div>
          </div>
        </div>""")
    return f"""<!doctype html>
<html lang="lv" data-lvpp-test-site="kurpirkt">
<head><meta charset="utf-8"><title>CF Test Page {page} — KurPirkt Fixture</title></head>
<body>
  <form id="headsearchform" action="/cena.php" method="GET"><input id="q" class="headsearchfield" name="q" value="cf test"></form>
  <div class="main_container">
    <div id="head_resultcount">Atrastas: <span itemprop="offerCount">{total_pages * 3}</span> preces <b>3</b> veikalos</div>
    {''.join(cards)}
  </div>
  <div class="paging"><a href="/cena.php?q=cf+test&amp;page=2{extra_qs}">2</a><font>1 - 30 , kopā: {total_pages * 3}</font><font>({total_pages} lapas)</font></div>
  <script src="/dist/chromium/content.js"></script>
</body>
</html>"""


CF_CHALLENGE_HTML = """<!doctype html>
<html>
<head><meta charset="utf-8"><title>Just a moment...</title></head>
<body style="font-family:sans-serif;padding:24px;background:#111;color:#fff;">
  <div id="challenge-stage">
    <h2>Simulated Security Verification</h2>
    <p>Verify you are human to continue loading results.</p>
    <button id="lvpp-test-verify-btn" type="button" style="padding:12px 20px;font-size:16px;cursor:pointer;"
      onclick="document.cookie='lvpp_test_cf_passed=1; path=/'; location.reload();">
      I am human (Verify)
    </button>
  </div>
</body>
</html>"""


SHOP_LEGAL_FIXTURES = {
    "dateks.lv": ('SIA "Dateks Grupa"', "40103269310"),
    "1a.lv": ('SIA "Kesko Senukai Digital"', "40203097250"),
    "220.lv": ('SIA "Pigu Latvia"', "40003835469"),
    "rdveikals.lv": ('SIA "MK TRADE"', "40003594670"),
    "euronics.lv": ('SIA "Euronics Latvia"', "40103217720"),
    "maxtrade.lv": ('Sabiedrība ar ierobežotu atbildību "HEMAT"', "40003044399"),
    "vienmer.lv": ('SIA "VIENMĒR"', "40103535607"),
}


def make_shop_profile_page(shop_slug: str, site: str = "salidzini") -> str:
    clean = (shop_slug or "").strip()
    key = clean.lower()
    legal_name, reg_nr = SHOP_LEGAL_FIXTURES.get(key, (f'SIA "{clean or "Demo Veikals"}"', "40103999123"))
    return f"""<!doctype html>
<html lang="lv" data-lvpp-test-site="{site}">
<head><meta charset="utf-8"><title>{clean} — Veikala profils</title></head>
<body>
  <main>
    <h1>Veikals {clean}</h1>
    <div class="shop-details">
      <p>Nosaukums: {legal_name}</p>
      <p>Reģistrācijas Nr.: {reg_nr}</p>
      <p>Adrese: Rīga, LV-1010</p>
      <p>Tālr.: +371 29123456</p>
      <p>IBAN: LV80HABA0551012345678</p>
    </div>
    <div id="reviews" class="shop-reviews">
      <p>Lietotāja atsauksme: labs veikals (decoy Reģ.nr. 50003582081)</p>
    </div>
  </main>
</body>
</html>"""


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def send_text(self, content: str, content_type: str, status: int = 200, extra_headers=None):
        data = content.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", f"{content_type}; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)

        if parsed.path == "/reset-cf":
            return self.send_text("OK", "text/plain", extra_headers={"Set-Cookie": "lvpp_test_cf_passed=0; Max-Age=0; path=/"})
        if parsed.path == "/pass-cf":
            return self.send_text("OK", "text/plain", extra_headers={"Set-Cookie": "lvpp_test_cf_passed=1; path=/"})
        if parsed.path == "/tests/unit_tests.html":
            return self.send_text(UNIT_HTML, "text/html")
        if parsed.path == "/tests/unit_tests_bundle.js":
            return self.send_text(UNIT_BUNDLE, "application/javascript")
        if parsed.path == "/dist/chromium/content.js":
            js = (ROOT / "dist/chromium/content.js").read_text(encoding="utf-8")
            return self.send_text(js, "application/javascript")
        if parsed.path == "/dist/chromium/popup/popup.html":
            html = (ROOT / "dist/chromium/popup/popup.html").read_text(encoding="utf-8")
            return self.send_text(html, "text/html")
        if parsed.path == "/dist/chromium/popup/popup.js":
            js = (ROOT / "dist/chromium/popup/popup.js").read_text(encoding="utf-8")
            return self.send_text(js, "application/javascript")
        if parsed.path.startswith("/veikals/"):
            shop_slug = urllib.parse.unquote(parsed.path[len("/veikals/"):]).strip("/")
            return self.send_text(make_shop_profile_page(shop_slug, site="salidzini"), "text/html")
        if parsed.path == "/veikals.php":
            shop_slug = (qs.get("shop", [""])[0] or "").strip()
            return self.send_text(make_shop_profile_page(shop_slug, site="kurpirkt"), "text/html")
        if parsed.path == "/kingston-16gb-ddr5":
            offset = int(qs.get("offset", ["0"])[0])
            return self.send_text(make_salidzini_page(offset), "text/html")
        if parsed.path == "/cena.php":
            page = int(qs.get("page", ["1"])[0])
            q = (qs.get("q", [""])[0] or "").lower()
            p1 = int(qs.get("p1", ["0"])[0] or "0")
            if "cf test" in q:
                frame_deny = qs.get("frame_deny", ["0"])[0] == "1"
                cookie_hdr = self.headers.get("Cookie", "")
                cf_passed = "lvpp_test_cf_passed=1" in cookie_hdr
                if page == 6 and not cf_passed:
                    hdrs = {"X-Frame-Options": "DENY"} if frame_deny else {"X-Frame-Options": "SAMEORIGIN"}
                    return self.send_text(CF_CHALLENGE_HTML, "text/html", status=403, extra_headers=hdrs)
                return self.send_text(make_kurpirkt_cftest_page(page, total_pages=10, frame_deny=frame_deny), "text/html")
            if "iphone 18" in q:
                return self.send_text(make_kurpirkt_iphone18_page(page, p1), "text/html")
            return self.send_text(make_kurpirkt_page(page), "text/html")
        self.send_response(404)
        self.end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    with socketserver.TCPServer(("127.0.0.1", port), Handler) as httpd:
        print(f"LV Price Pro Test Server running on http://127.0.0.1:{port}", flush=True)
        httpd.serve_forever()
