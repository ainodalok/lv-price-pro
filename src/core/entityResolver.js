// Two-level wholesale SKU normalization, 12-row Hard Variant Veto Matrix & model grouping.
// Zero deps, zero ES2018 lookbehinds, zero hot-loop RegExp allocations.

import { canonicalShop } from './shopNormalizer.js';
import { extractSpecs } from './specExtractor.js';
import { extractSkus, stripDiacritics } from './tokenizer.js';

const APPLE_EU = new Set('HX PX ZD DN ZM QN PM ET LT PL SE KN FS TY RM'.split(' '));
const SAM_CSC = new Set('EUE EUB EUX SEB EUD BTU BTE DBT XEF PHN XEO'.split(' '));
const LAP_RE = /(?:^|[^a-zа-я0-9])(?:macbook|thinkpad|ideapad|legion|yoga|probook|elitebook|pavilion|victus|omen|zenbook|vivobook|aspire|nitro|latitude|inspiron|xps|laptop|notebook|portativais|klepjdator|keyboard|klaviatur|ноутбук|клавиатур)(?=$|[^a-zа-я0-9])/i;
const TAB_RE = /(?:ipad|galaxy\s+tab|redmi\s+pad|xiaomi\s+pad|lenovo\s+tab|watch|planset)/i;
const AP = /^(M[A-Z0-9]{4})([A-Z]{2})(?:\/|-)([A-Z])$/, SM = /^(SM-[A-Z]\d{3,4}[A-Z])([A-Z]{2})([A-Z0-9])([A-Z]{3})?$/;
const SMS = /^SM-[A-Z]\d{3,4}[A-Z]?$/, SSD = /^(MZ-[A-Z0-9]{3}(?:\d{3}|\dT\d)[A-Z])(?:W|\/(?:EU|AM|US|WW|KR|CN))?$/;
const LG = /^(\d{2}[A-Z]{2}\d{3,4}[A-Z]?(?:-[A-Z0-9]{1,3})?)\.(?:AEUQ|AEUM|AEU|BEU|APD|AWZ|AUS)$/;
const FURY = /^(KF[45]\d{2}C\d{2}[A-Z])([BW])([A-Z0-9]*[-/]\d{1,3})$/, HP = /^([A-Z0-9]{6,8})#([A-Z0-9]{3})$/;
const LEN = /^((?:8[0-3]|2[01]|1[123]|90|ZA)[A-Z0-9]{6})([A-Z]{2})$/, ASUS = /^(90[A-Z]{2}[A-Z0-9]{4})-[A-Z0-9]{4,8}$/;
const mk = (raw, e, h, bf) => ({ raw, entitySkuKey: e, historySkuKey: h, brandFamily: bf });

export function normalizeSku(rawSku, domain = 'generic') {
  const raw = String(rawSku || '').trim().toUpperCase().replace(/_/g, '-');
  if (!raw) return mk('', '', '', 'generic');
  let m;
  if ((m = raw.match(AP))) { const [, b, r, v] = m, f = `${b}${r}/${v}`; return mk(f, APPLE_EU.has(r) && domain !== 'laptop' && domain !== 'keyboard' && r !== 'LL' ? b : f, r === 'LL' ? f : APPLE_EU.has(r) ? b : f, 'apple'); }
  if ((m = raw.match(SM))) return mk(raw, m[4] && SAM_CSC.has(m[4]) ? `${m[1]}${m[2]}${m[3]}` : raw, `${m[1]}*${m[3]}`, 'samsung_mobile');
  if (SMS.test(raw)) return mk(raw, raw, raw, 'samsung_mobile');
  if ((m = raw.match(SSD))) return mk(raw, m[1], m[1], 'samsung_ssd');
  if ((m = raw.match(LG))) return mk(raw, m[1], m[1], 'lg_monitor');
  if ((m = raw.match(FURY))) return mk(raw, raw, `${m[1]}*${m[3]}`, 'kingston_fury');
  if ((m = raw.match(HP))) return mk(raw, domain === 'display' || domain === 'monitor' || domain === 'printer' ? m[1] : raw, m[1], 'hp');
  if ((m = raw.match(LEN))) return mk(raw, raw, m[1], 'lenovo');
  if ((m = raw.match(ASUS))) return mk(raw, raw, m[1], 'asus');
  return mk(raw, raw, raw, 'generic');
}

const TIERS = 'pro max ultra mini air lite fe se plus ti super xtx xt x3d'.split(' ').map((w) => [w, new RegExp(`(?:^|[^a-z0-9])${w}(?=$|[^a-z0-9])`)]);
const JT = /(?:^|[^a-z0-9])\d{4}(xtx|xt|ti|x3d)(?=$|[^a-z0-9])/g, ET = /(?:^|[^a-z0-9])(1[6-9]e)(?=$|[^a-z0-9])/i;
const CSFX = /(?:^|[^a-z0-9])(?:(?:core\s+(?:ultra\s+)?|intel\s+|i[3579][\s-]?)\d{3,5}|(?:ryzen\s+[3579]\s+)?[5789]\d{3}|1[0-4]\d{3})(kf|ks|k|f)(?=$|[^a-z0-9])/i;
const COLS = 'black:black,melns,melna,черн,obsidian,midnight,graphite|white:white,balts,balta,бел,starlight|silver:silver,sudrab,серебр|gold:gold,zelta,золот,desert|blue:blue,zils,zila,син,голуб|green:green,zals,zala,зелен|red:red,sarkans,sarkana,красн|pink:pink,roza,розов|purple:purple,violet,фиолет|gray:gray,grey,peleks,сер'.split('|').map((r) => { const [c, w] = r.split(':'); return [c, w.split(',')]; });
const EQ = 'ramGb:ram_capacity kitCount:ram_kit ddr:ram_ddr cl:ram_cl speedMhz:ram_speed formFactor:ram_form_factor vramGb:gpu_vram chipModel:gpu_chip cpuModel:cpu_model panelType:panel_type resTier:resolution cellular:cellular os:os kbLayout:kb_layout'.split(' ').map((p) => p.split(':'));

function getTiers(t) {
  const s = new Set();
  for (const [w, re] of TIERS) if (re.test(t)) s.add(w);
  JT.lastIndex = 0; let m;
  while ((m = JT.exec(t)) !== null) s.add(m[1]);
  if ((m = t.match(CSFX))) s.add(`cpu_${m[1].toLowerCase()}`);
  if ((m = t.match(ET))) s.add(m[1].toLowerCase());
  return s;
}
const getCol = (t) => { for (const [c, ws] of COLS) for (const w of ws) if (t.includes(w)) return c; return null; };
const skuM = (it, sp) => { const sk = Array.isArray(it.skus) && it.skus.length ? it.skus : extractSkus(it.title || ''); return sk[0] ? normalizeSku(sk[0], LAP_RE.test(stripDiacritics(`${it.title || ''} ${it.category || ''}`)) ? 'laptop' : (sp?.profile || 'generic')) : null; };
const vt = (reason) => ({ veto: true, reason });

export function checkVariantVeto(a, b) {
  if (!a || !b) return vt('missing_item');
  if (Boolean(a.isUsed) !== Boolean(b.isUsed)) return vt('condition');
  const sa = a._specs || extractSpecs(a), sb = b._specs || extractSpecs(b), ta = stripDiacritics(a.title || ''), tb = stripDiacritics(b.title || ''), ma = skuM(a, sa), mb = skuM(b, sb);
  if (sa.storageGb != null && sb.storageGb != null && Math.abs(sa.storageGb - sb.storageGb) > 1) return vt('storage');
  for (const [k, r] of EQ) if (sa[k] != null && sb[k] != null && sa[k] !== sb[k]) return vt(r);
  if (sa.profile === 'ram' || sb.profile === 'ram') { if (Boolean(sa.ecc) !== Boolean(sb.ecc)) return vt('ram_ecc'); if (Boolean(sa.rgb) !== Boolean(sb.rgb)) return vt('rgb'); }
  if (sa.profile === 'gpu' || sb.profile === 'gpu') { if (Boolean(sa.oc) !== Boolean(sb.oc)) return vt('gpu_oc'); if (Boolean(sa.lowProfile) !== Boolean(sb.lowProfile)) return vt('gpu_low_profile'); }
  const tra = getTiers(ta), trb = getTiers(tb);
  if (tra.size !== trb.size || [...tra].some((v) => !trb.has(v))) return vt('model_tier');
  if (sa.diagonalInch != null && sb.diagonalInch != null && Math.abs(sa.diagonalInch - sb.diagonalInch) > 0.3) return vt('diagonal');
  if ((TAB_RE.test(ta) || TAB_RE.test(tb)) && Boolean(sa.cellular === '5G' || sa.cellular === 'LTE') !== Boolean(sb.cellular === '5G' || sb.cellular === 'LTE')) return vt('cellular');
  if ((sa.packaging === 'tray' || sb.packaging === 'tray') && sa.packaging !== sb.packaging) return vt('packaging');
  if (Boolean(sa.heatsink) !== Boolean(sb.heatsink)) return vt('heatsink');
  if (ma && mb && ma.brandFamily === mb.brandFamily) {
    if (ma.brandFamily === 'apple' && ma.raw.includes('LL/') !== mb.raw.includes('LL/')) return vt('region_sim');
    if ((ma.brandFamily === 'lenovo' || (ma.brandFamily === 'hp' && (LAP_RE.test(ta) || LAP_RE.test(tb)))) && ma.historySkuKey === mb.historySkuKey && ma.raw !== mb.raw) return vt('kb_layout');
    if (ma.brandFamily === 'samsung_mobile' && ma.entitySkuKey !== mb.entitySkuKey && ma.historySkuKey !== mb.historySkuKey) return vt('storage');
  }
  if ((sa.packQty != null || sb.packQty != null) && Math.abs((sa.packQty || 1) - (sb.packQty || 1)) / Math.max(sa.packQty || 1, sb.packQty || 1) > 0.03) return vt('pack_qty');
  const ka = a._entityKey || ma?.entitySkuKey || '', kb = b._entityKey || mb?.entitySkuKey || '', same = Boolean(ka && kb && ka === kb), pa = a._effPrice ?? a.price, pb = b._effPrice ?? b.price;
  if (pa > 0 && pb > 0 && Math.max(pa, pb) / Math.min(pa, pb) > (same ? 2.8 : 2.2)) return vt('price_ratio');
  if (!same) { const ca = getCol(ta), cb = getCol(tb); if (ca && cb && ca !== cb) return vt('color_no_sku'); }
  return { veto: false, reason: null };
}

export function groupItemsByModel(items) {
  if (!Array.isArray(items) || !items.length) return [];
  const byKey = new Map(), ord = [];
  for (const item of items) {
    const key = item._entityKey || skuM(item, item._specs)?.entitySkuKey || '';
    if (!key) { ord.push({ anchor: item, offers: [item] }); continue; }
    let b = byKey.get(key), joined = false;
    if (!b) { b = []; byKey.set(key, b); }
    for (const cl of b) if (cl.offers.every((o) => !checkVariantVeto(o, item).veto)) { cl.offers.push(item); joined = true; break; }
    if (!joined) { const cl = { anchor: item, offers: [item] }; b.push(cl); ord.push(cl); }
  }
  return ord.map(({ anchor, offers }) => {
    if (offers.length <= 1) return { ...anchor, _modelOffers: null };
    const sorted = [...offers].sort((x, y) => (x._effPrice ?? x.price ?? Infinity) - (y._effPrice ?? y.price ?? Infinity)), shops = new Set();
    let minP = Infinity, maxP = -Infinity;
    for (const o of sorted) {
      const sk = o.canonicalShop || canonicalShop(o.shop || '', o.shopUrl || '') || (o.shop || '').toLowerCase();
      if (sk) shops.add(sk);
      const p = o._effPrice ?? o.price;
      if (Number.isFinite(p)) { if (p < minP) minP = p; if (p > maxP) maxP = p; }
    }
    return { ...anchor, _modelOffers: sorted, _modelShopCount: shops.size || sorted.length, _modelPriceMin: Number.isFinite(minP) ? minP : null, _modelPriceMax: Number.isFinite(maxP) ? maxP : null };
  });
}
