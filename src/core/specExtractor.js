// 10-profile Spec Ontology, bounded €/unit normalization & Baymard parametric facets.
// Zero deps, zero ES2018 lookbehinds, zero hot-loop RegExp allocations.

import { extractSkus, stripDiacritics } from './tokenizer.js';

const wb = (p, f = 'i') => new RegExp(`(?:^|[^a-zа-я0-9])(?:${p})(?=$|[^a-zа-я0-9])`, f);
const wa = (p, f = 'i') => new RegExp(`(?:^|[^a-z0-9])(?:${p})(?=$|[^a-z0-9])`, f);

const ENC = wb('enclosure|caddy|dock(?:ing)?|korpus[a-z]*|kabata|diskless|bez\\s+disk|(?:hdd|ssd|m\\.?2)\\s+(?:case|box|korpus|adapter)|карман|(?:корпус|бокс)\\s+для');
const UPTO = /(?:up\s+to|max\.?|maks\.?|lidz|supports?|atbalsta|до|макс\.?)\s*$/i, TIER_MAX = /(?:^|[^a-z0-9])(?:pro|m[1-9]|ryzen\s+ai)\s+max\s*$/i, CACHEL = /(?:cache|bufer|buffer|dram|slc)\s*[:=-]?\s*$/i;
const isUpToCap = (l) => UPTO.test(l) && !TIER_MAX.test(l);
const RATE = /^\s*(?:\/\s*s(?=$|[^a-z0-9])|ps(?=$|[^a-z0-9])|tbw(?=$|[^a-z0-9])|cache|bufer|buffer|dram|slc|read|write)/i;
const PREPL = /(?:for|prieks|do|na|fur|для|skirtas)\s+(?:[a-z0-9-]+\s+){0,2}$/i;
const COMP = wb('iphone|ipad|macbook|imac|galaxy\\s+(?:(?:[sazm]|tab\\s*[a-z]?)\\s*\\d+|z\\s*(?:fold|flip))|redmi|poco|pixel\\s*\\d+|oneplus|thinkpad|ideapad|legion|yoga|probook|elitebook|pavilion|victus|zenbook|vivobook|aspire|nitro|latitude|inspiron|xps|viedtalrun|telefon|portativais|klepjdator|planset|laptop|notebook|smartphone|tablet|ps5|xbox|ноутбук|смартфон|планшет');
const RAMR = wb('(?:lp)?ddr[345]|so-?dimm|u?dimm|valueram|vengeance|trident\\s*z|ripjaws|fury\\s+(?:beast|renegade|impact)|[1-8]\\s*[xх×*]\\s*(?:2|4|8|12|16|24|32|48|64)\\s*gb');
const FLSH = wb('micro\\s*sd(?:xc|hc)?|sdxc|sdhc|sd\\s+card|usb\\s+flash|flash\\s+drive|zibatmin|pendrive|флешк');
const HDDR = wb('hdd|barracuda|ironwolf|skyhawk|exos|seagate|wd\\s+(?:red|purple|gold)|(?:5400|7200)\\s*rpm|sata\\s*(?:iii|3|6\\s*gb)|жесткий\\s+диск');
const SSDR = wb('ssd|nvme|m\\.?2\\s*(?:2280|2230)|9[89]0\\s*pro|sn850[a-z]?|kc3000');
const GPUR = wb('geforce|radeon|rtx\\s*\\d{4}|gtx\\s*\\d{3,4}|rx\\s*\\d{3,4}|arc\\s*[ab]\\d{3}|videokart|видеокарт');
const CPUR = wb('procesor|processor|cpu|ryzen\\s+[3579]|core\\s+(?:ultra\\s+)?i?[3579][\\s-]?\\d{3,5}[a-z]{0,2}|xeon|процессор');
const DSPR = wb('monitor|televizor|smart\\s*tv|tv|oled\\s*tv|qled|ultragear|odyssey|proart|монитор|телевизор');
const PSUR = wb('psu|barosanas\\s+bloks|power\\s+supply|блок\\s+питания|80\\s*\\+?\\s*plus|atx\\s*3\\.[01]');
const BATR = wb('power\\s*bank|akumulator|baterij|battery|аккумулятор|пауэрбанк|procore|ups|\\d{2}v\\s+\\d(?:\\.\\d)?\\s*ah|\\d(?:\\.\\d)?\\s*ah\\s+\\d{2}v|\\d{4,5}\\s*mah');
const ELEC = wb('\\d+\\s*(?:w|kw|v|hz|mhz|ghz|mah|ah|gb|tb|inch)|ssd|hdd|nvme|ddr[345]|rtx|gtx|radeon|ryzen|intel|laptop|telefon|monitor|tejkann|kettle|vacuum|printer|router|tv');

const DUAL = wa('(\\d{1,3})\\s*(?:gb)?\\s*[/+]\\s*(\\d{2,4})\\s*(gb|tb)'), DH1 = wa('(?:4|8|12|16|24|32|64)\\s*gb'), DH2 = wa('(?:128|256|512)\\s*gb|\\d\\s*tb');
const CBR = /(?:ssd|nvme|hdd|lenovo|asus|acer|dell|hp|msi|apple|samsung|xiaomi)/i, FMU = wa('\\d+(?:[.,]\\d+)?\\s*(?:kg|g|gr|l|ml)');
const DDR = wa('((?:lp)?ddr[345])'), SOD = wa('so[\\s-]?dimm'), DIM = wa('u?dimm'), ECC = wa('ecc'), RGB = wa('rgb'), CL = wa('(?:cl\\s*-?\\s*|c)(\\d{2})');
const SPD = wa('(\\d{4})\\s*(?:mhz|mt\\s*\\/\\s*s|mts)'), SPD2 = /(?:ddr[345][\s-]|-\s+)(\d{4})(?=$|[^a-z0-9])/i, RKIT = wa('(\\d)\\s*[xх×*]\\s*(\\d{1,3})\\s*gb');
const GPUM = wa('(rtx|gtx|rx|arc)\\s*([ab]?\\d{3,4})(?:\\s*(ti\\s*super|super|ti|xtx|xt|gre))?'), OC = wa('oc|overclock|o\\d{1,2}g'), LP = wa('low[\\s-]?profile|lp');
const CPUM = wa('(ryzen\\s+[3579]\\s+\\d{4}[a-z0-9]{0,3}|core\\s+ultra\\s+[579]\\s+\\d{3}[a-z]{0,2}|(?:core\\s+)?i[3579][\\s-]?\\d{4,5}[a-z]{0,2})');
const CORE = wb('(\\d{1,2})[\\s-]?(?:cores?|kodol|ядер|ядра)'), TRAY = wa('tray|mpk|oem|bulk'), BOX = wa('box'), HZ = wa('(\\d{2,3})\\s*hz');
const DIAG = /(?:^|[^a-z0-9])(\d{1,2}(?:\.\d)?)\s*(?:''|"|″|”|inch|collas?|дюйм)/i, MONC = /(?:^|[^a-z0-9])(2[2-9]|3[0-9]|4[0-9]|5[05]|65|75|85)[a-z]{2}\d{3,4}/i;
const PNLS = [[/qd[\s-]?oled/i,'QD-OLED'],[wa('woled|oled|amoled'),'OLED'],[/mini[\s-]?led/i,'Mini-LED'],[wa('qled'),'QLED'],[wa('ips'),'IPS'],[wa('va'),'VA'],[wa('tn'),'TN']];
const RESS = [[wa('8k'),'8K'],[wa('5k'),'5K'],[wa('4k|uhd|2160p|3840x2160'),'4K'],[wa('uwqhd|3440x1440'),'UWQHD'],[wa('qhd|wqhd|1440p|2560x1440'),'QHD'],[wa('fhd|full\\s*hd|1080p|1920x1080'),'FHD']];
const C5G = wa('5g'), CLTE = wa('lte|4g|cellular'), CWIFI = wa('wi[\\s-]?fi'), OSNO = wa('no\\s*os|bez\\s*os|freedos|dos');
const KBR = wa('(nordic|en\\/ru|eng\\/rus|(?:us|de|uk|german)\\s+kb|keyboard\\s+(?:en|us|de|ru|lv|nordic))');
const PSUW = wa('(\\d{3,4})\\s*w'), PSUE = wa('(titanium|platinum|gold|silver|bronze)');
const BWH = wa('(\\d+(?:\\.\\d+)?)\\s*wh'), BV = wa('(\\d+(?:\\.\\d+)?)\\s*v'), BAH = wa('(\\d+(?:\\.\\d+)?)\\s*ah'), BMAH = wa('(\\d{4,6})\\s*mah');
const FKIT = wa('(\\d{1,2})\\s*[xх×*]\\s*(\\d+(?:\\.\\d+)?)\\s*(kg|g|gr|l|ml)'), PK1 = wb('(\\d{1,3})\\s*[-]?\\s*(?:pack|gab\\.?|pcs|stk|шт\\.?)'), PK2 = /(?:pack\s+of|komplekts)\s+(\d{1,3})(?=$|[^a-z0-9])/i;
const CAPG = wa('(\\d+(?:\\.\\d+)?)\\s*(tb|gb)', 'gi'), GBG = wa('(\\d{1,3})\\s*gb', 'gi'), FMG = wa('(\\d+(?:\\.\\d+)?)\\s*(kg|g|gr|l|ml)', 'gi');
const STKS = new Set([2,4,6,8,12,16,24,32,48,64,96,128]);
const r2 = (n) => Math.round(n * 100) / 100, fUL = (v, u) => `${v.toFixed(2).replace('.', ',')} €/${u}`;
const fSt = (g) => (!g ? '' : g >= 1000 && (g % 1000 === 0 || g % 1024 === 0) ? `${Math.round(g / (g % 1024 === 0 ? 1024 : 1000))}TB` : `${Math.round(g)}GB`);
const pck = (a, t) => { for (const [re, v] of a) if (re.test(t)) return v; return null; };
const rng = (m, lo, hi) => (m && +m[1] >= lo && +m[1] <= hi ? +m[1] : null);

const COMP_SPEC = wb('iphone|ipad|macbook|imac|galaxy\\s+(?:(?:[sazm]|tab\\s*[a-z]?)\\s*\\d+|z\\s*(?:fold|flip))|redmi|poco|pixel\\s*\\d+|oneplus|thinkpad|ideapad|legion|yoga|probook|elitebook|pavilion|victus|zenbook|vivobook|aspire|nitro|latitude|inspiron|xps|viedtalrun|telefon|planset|smartphone|tablet|смартфон|планшет');
const COMP_CON = wb('ps5|xbox');

function detectProfile(t, cat) {
  const all = `${t} ${cat}`, enc = ENC.test(t), cm = COMP.exec(t), isRam = RAMR.test(t), isStor = FLSH.test(t) || HDDR.test(t) || SSDR.test(t);
  const compGenericOnly = cm && !COMP_SPEC.test(t);
  if (isRam && !SSDR.test(t) && !HDDR.test(t) && !CPUR.test(t) && !DUAL.test(t) && (!cm || compGenericOnly)) return 'ram';
  if (!enc && isStor && !CPUR.test(t) && !DUAL.test(t) && cm && compGenericOnly && COMP_CON.test(t) && !/playstation|konsole|console/i.test(t)) return 'storage';
  if ((cm && !PREPL.test(t.slice(Math.max(0, cm.index - 24), cm.index))) || (!isRam && (DUAL.test(t) || (DH1.test(t) && DH2.test(t) && CBR.test(t))))) return 'composite';
  if (isRam && !SSDR.test(t)) return 'ram';
  if (!enc && isStor) return 'storage';
  if (!enc && GPUR.test(t)) return 'gpu';
  if (CPUR.test(t) && !/(?:motherboard|pamatplat|cooler|dzesetaj)/i.test(t)) return 'cpu';
  if (DSPR.test(all) && !/(?:mount|turetaj|kabel|cable|bracket|stativ|adapter)/i.test(t)) return 'display';
  if (PSUR.test(all) && !/(?:ladetaj|charger|gan|adapter|ups|tejkann|kettle)/i.test(t)) return 'psu';
  if (!enc && BATR.test(all)) return 'battery';
  return !enc && !ELEC.test(t) && FMU.test(t) ? 'fmcg' : 'generic';
}

const getGpu = (t) => {
  const m = t.match(GPUM); let vramGb = null, vm; GBG.lastIndex = 0;
  while ((vm = GBG.exec(t)) !== null) if (+vm[1] >= 4 && +vm[1] <= 48) { vramGb = +vm[1]; break; }
  return { chipModel: m ? `${m[1].toUpperCase()} ${m[2].toUpperCase()}${m[3] ? ' ' + m[3].replace(/\s+/g, ' ').trim().toUpperCase() : ''}` : null, vramGb, oc: OC.test(t), lowProfile: LP.test(t) };
};
const getCpu = (t) => { const m = t.match(CPUM); return { cpuModel: m ? m[1].replace(/\s+/g, ' ').trim().toUpperCase() : null, cores: rng(t.match(CORE), 2, 96), packaging: TRAY.test(t) ? 'tray' : BOX.test(t) ? 'box' : null }; };
const getDisp = (t, isD) => { const d = rng(t.match(DIAG), 4, 105), c = d == null && isD ? t.match(MONC) : null; return { diagonalInch: d ?? (c ? +c[1] : null), refreshHz: rng(t.match(HZ), 50, 540), panelType: pck(PNLS, t), resTier: pck(RESS, t) }; };

export function extractSpecs(item, _q = '') {
  const raw = item?.title || '', t = stripDiacritics(raw).replace(/(\d+),(\d{1,3})(?!\d)/g, '$1.$2');
  const skus = Array.isArray(item?.skus) ? item.skus : extractSkus(raw), profile = detectProfile(t, stripDiacritics(item?.category || ''));
  const packQty = rng(t.match(PK1) || t.match(PK2), 1, 500), s = { profile, packQty, specPills: [], facets: {} };
  const put = (p, k, v = p) => { if (p) { s.specPills.push(p); if (k && v) s.facets[k] = v; } };

  if (profile === 'storage') {
    const storageKind = FLSH.test(t) ? 'flash' : HDDR.test(t) ? 'hdd' : 'ssd';
    let storageGb = null, m;
    if (!ENC.test(t)) { CAPG.lastIndex = 0; while ((m = CAPG.exec(t)) !== null) { if (isUpToCap(t.slice(Math.max(0, m.index - 24), m.index)) || CACHEL.test(t.slice(Math.max(0, m.index - 16), m.index)) || RATE.test(t.slice(m.index + m[0].length, m.index + m[0].length + 16))) continue; const gb = m[2].toLowerCase() === 'tb' ? +m[1] * 1000 : +m[1]; if (gb >= 16 && gb <= 32000 && (storageGb === null || gb > storageGb)) storageGb = gb; } }
    const interfaceType = /nvme|pcie/i.test(t) ? 'NVMe' : /sata/i.test(t) ? 'SATA' : /micro\s*sd/i.test(t) ? 'microSD' : /usb/i.test(t) ? 'USB' : null;
    const heatsink = /(?:heatsink|radiator|dzesetaj|радиатор)/i.test(t) || skus.some((k) => /^MZ-[A-Z0-9]{6}C(?:W|\/|$)/i.test(k));
    Object.assign(s, { storageKind, storageGb, interfaceType, heatsink });
    if (storageGb) put(fSt(storageGb), 'storage'); put(interfaceType || storageKind.toUpperCase(), interfaceType ? 'interface' : null); if (heatsink) put('Heatsink');
  } else if (profile === 'ram') {
    const dm = t.match(DDR), km = RKIT.exec(t);
    const spd1 = rng(t.match(SPD), 1333, 9600), spd2Raw = rng(t.match(SPD2), 1333, 9600);
    const spd2 = spd2Raw != null && (spd2Raw % 100 === 0 || spd2Raw === 1333 || spd2Raw === 1866 || spd2Raw === 2133 || spd2Raw === 2666 || spd2Raw === 2933) ? spd2Raw : null;
    const o = { ramGb: null, kitCount: null, ddr: dm ? dm[1].toUpperCase() : null, speedMhz: spd1 ?? spd2, cl: rng(t.match(CL), 9, 64), formFactor: SOD.test(t) ? 'SO-DIMM' : DIM.test(t) ? 'DIMM' : null, ecc: ECC.test(t) && !/non[\s-]?ecc/i.test(t), rgb: RGB.test(t), ramAmbiguous: false };
    let kt = null, kp = null, ks = -1, ke = -1, st = null, sGb = null, gm;
    if (km && +km[1] >= 1 && +km[1] <= 8 && STKS.has(+km[2])) { o.kitCount = +km[1]; kp = +km[2]; kt = o.kitCount * kp; ks = km.index; ke = ks + km[0].length; }
    GBG.lastIndex = 0;
    while ((gm = GBG.exec(t)) !== null) { if ((ks >= 0 && gm.index >= ks && gm.index < ke) || RATE.test(t.slice(gm.index + gm[0].length, gm.index + gm[0].length + 14))) continue; const v = +gm[1]; if (v >= 4 && v <= 512 && (st === null || v > st)) st = v; }
    for (const k of skus || []) { const m = String(k).match(/[-/](\d{1,3})$/); if (m && +m[1] >= 4 && +m[1] <= 256) { sGb = +m[1]; break; } }
    if (kt !== null && st !== null) { o.ramGb = st === kp && sGb === st ? st : kt; if (o.kitCount > 1 && st === kp && kt !== st && sGb !== kt && sGb !== st) o.ramAmbiguous = true; }
    else if (kt !== null) o.ramGb = kt; else if (st !== null) { o.ramGb = st; o.kitCount = 1; }
    Object.assign(s, o);
    put(o.ddr, 'ddr'); if (o.ramGb) put(`${o.ramGb}GB`, 'ram'); if (o.speedMhz) put(`${o.speedMhz}MHz`, 'speed');
    if (o.cl) put(`CL${o.cl}`, 'cl'); if (o.formFactor) s.facets.formFactor = o.formFactor;
  } else if (profile === 'gpu') {
    const g = getGpu(t); Object.assign(s, g); put(g.chipModel); if (g.vramGb) put(`${g.vramGb}GB`, 'vram'); if (g.oc) put('OC'); if (g.lowProfile) put('LP');
  } else if (profile === 'cpu') {
    const c = getCpu(t); Object.assign(s, c); put(c.cpuModel); if (c.cores) put(`${c.cores}C`); if (c.packaging) put(c.packaging.toUpperCase(), 'packaging');
  } else if (profile === 'display') {
    const d = getDisp(t, true); Object.assign(s, d);
    if (d.diagonalInch) put(`${d.diagonalInch}"`, 'diagonal'); if (d.refreshHz) put(`${d.refreshHz}Hz`, 'refresh'); put(d.panelType, 'panel'); put(d.resTier, 'res');
  } else if (profile === 'composite') {
    let ramGb = null, storageGb = null, m;
    const sm = t.match(DUAL);
    if (sm) { const a = +sm[1], st = sm[3].toLowerCase() === 'tb' ? +sm[2] * 1000 : +sm[2]; if (a >= 2 && a <= 128 && st >= 32 && st <= 8000) { ramGb = a; storageGb = st; } }
    if (ramGb === null || storageGb === null) {
      const ex = []; CAPG.lastIndex = 0;
      while ((m = CAPG.exec(t)) !== null) {
        const l = t.slice(Math.max(0, m.index - 18), m.index), r = t.slice(m.index + m[0].length, m.index + m[0].length + 18);
        if (isUpToCap(l) || RATE.test(r) || /(?:rtx|gtx|rx\s*\d|gddr)/i.test(l) || /^\s*gddr/i.test(r)) continue;
        const u = m[2].toLowerCase(), gb = u === 'tb' ? +m[1] * 1000 : +m[1];
        if (u === 'tb' || /(?:ssd|nvme|hdd|ufs|emmc|rom|storage)/i.test(r) || /(?:ssd|nvme|hdd)\s*$/i.test(l)) { if (storageGb === null && gb >= 32 && gb <= 8000) storageGb = gb; }
        else if (/(?:ram|ddr[345]|lpddr|memory)/i.test(r) || /(?:ram|ddr[345]|lpddr)\s*$/i.test(l)) { if (ramGb === null && gb >= 2 && gb <= 128) ramGb = gb; }
        else ex.push(gb);
      }
      ex.sort((a, b) => b - a);
      for (const gb of ex) { if (storageGb === null && (gb >= 64 || (ramGb !== null && gb > ramGb))) storageGb = gb; else if (ramGb === null && gb >= 2 && gb <= 128 && gb !== storageGb) ramGb = gb; }
    }
    const d = getDisp(t, false), kbM = t.match(KBR);
    const cp = { ramGb, storageGb, diagonalInch: d.diagonalInch, refreshHz: d.refreshHz, panelType: d.panelType, cellular: C5G.test(t) ? '5G' : CLTE.test(t) ? 'LTE' : CWIFI.test(t) ? 'Wi-Fi' : null, os: OSNO.test(t) ? 'NoOS' : /win(?:dows)?\s*11\s*pro/i.test(t) ? 'Win11Pro' : /win(?:dows)?\s*11/i.test(t) ? 'Win11' : /win(?:dows)?\s*10/i.test(t) ? 'Win10' : /macos/i.test(t) ? 'macOS' : null, kbLayout: kbM ? kbM[1].toUpperCase().replace(/\s+/g, '_') : null, chipModel: GPUR.test(t) ? getGpu(t).chipModel : null, cpuModel: CPUR.test(t) ? getCpu(t).cpuModel : null };
    Object.assign(s, cp);
    if (ramGb) put(`${ramGb}GB RAM`, 'ram', `${ramGb}GB`); if (storageGb) put(fSt(storageGb), 'storage'); if (d.diagonalInch) put(`${d.diagonalInch}"`, 'diagonal'); put(cp.cellular, 'cellular');
  } else if (profile === 'psu') {
    const watts = rng(t.match(PSUW), 300, 2000), em = t.match(PSUE), efficiency = em ? em[1].toLowerCase() : null;
    Object.assign(s, { watts, efficiency });
    if (watts) put(`${watts}W`, 'watts'); if (efficiency) { const c = efficiency[0].toUpperCase() + efficiency.slice(1); put(`80+ ${c}`, 'efficiency', c); }
  } else if (profile === 'battery') {
    const whm = t.match(BWH), vm = t.match(BV), ahm = t.match(BAH), mahm = t.match(BMAH);
    const wh = whm ? +whm[1] : vm && ahm ? +vm[1] * +ahm[1] : mahm ? (+mahm[1] * 3.7) / 1000 : null;
    s.wh = wh != null && wh >= 10 && wh <= 2000 ? Math.round(wh * 10) / 10 : null;
    if (s.wh) put(`${s.wh}Wh`);
  } else if (profile === 'fmcg') {
    let ks = -1, ke = -1, kv = null, kk = null, sw = null, sv = null, m;
    const km = FKIT.exec(t);
    if (km && +km[1] >= 1 && +km[1] <= 48 && +km[2] > 0) { ks = km.index; ke = ks + km[0].length; const u = km[3].toLowerCase(); kk = u[0] === 'k' || u[0] === 'g' ? 'w' : 'v'; kv = +km[1] * (u === 'kg' || u === 'l' ? +km[2] : +km[2] / 1000); }
    FMG.lastIndex = 0;
    while ((m = FMG.exec(t)) !== null) {
      if (ks >= 0 && m.index >= ks && m.index < ke) continue;
      const v = +m[1], u = m[2].toLowerCase(); if (!(v > 0)) continue;
      if (u[0] === 'k' || u[0] === 'g') { const kg = u === 'kg' ? v : v / 1000; if (kg >= 0.02 && kg <= 200) sw = kg; }
      else { const l = u === 'l' ? v : v / 1000; if (l >= 0.05 && l <= 200) sv = l; }
    }
    const w = kk === 'w' ? (sw != null && Math.abs(sw - kv) / kv <= 0.05 ? sw : kv) : sw, v = kk === 'v' ? (sv != null && Math.abs(sv - kv) / kv <= 0.05 ? sv : kv) : sv;
    s.weightKg = w ? Math.round(w * 1000) / 1000 : null; s.volumeL = v ? Math.round(v * 1000) / 1000 : null;
    if (s.weightKg) put(s.weightKg >= 1 ? `${s.weightKg}kg` : `${Math.round(s.weightKg * 1000)}g`);
    if (s.volumeL) put(s.volumeL >= 1 ? `${s.volumeL}L` : `${Math.round(s.volumeL * 1000)}ml`);
  }
  if (packQty != null) { s.facets.pack = `${packQty}x`; if (packQty > 1 && s.specPills.length < 4) s.specPills.push(`${packQty}x`); }
  s.specPills = s.specPills.slice(0, 4);
  return s;
}

const okM = (v, m) => !(m > 0 && (v > m * 10 || v < m * 0.1));
const bnd = (v, lo, hi, u, p, m) => (v >= lo && v <= hi && okM(r2(v), m) ? { value: r2(v), unit: u, label: fUL(r2(v), u), source: 'computed', profile: p } : null);

export function computeUnitPrice(item, specs, cohortMedian = null) {
  if (!item || item._isAccessory === true) return null;
  if (item.nativeUnitPrice) {
    let nv = item.nativeUnitPrice.value ?? item.nativeUnitPrice.pricePerUnit;
    const nu = item.nativeUnitPrice.unit;
    if (Number.isFinite(nv) && nv > 0 && nu) {
      if (item.price > 0 && item._effPrice > 0 && Math.abs(item._effPrice - item.price) > 0.005) {
        nv = nv * (item._effPrice / item.price);
      }
      if (okM(r2(nv), cohortMedian)) return { value: r2(nv), unit: nu, label: fUL(r2(nv), nu), source: 'native', profile: 'native' };
    }
  }
  const p = specs?.profile, pr = item._effPrice ?? item.price;
  if (!specs || !(pr > 0) || p === 'composite' || p === 'gpu' || p === 'cpu' || p === 'display') return null;
  if (p === 'storage' && specs.storageGb) {
    const gb = specs.storageGb;
    if (specs.storageKind === 'flash') return gb >= 16 && gb < 250 ? bnd(pr / (gb / 100), 2, 250, '100GB', p, cohortMedian) : gb >= 250 && gb <= 2048 ? bnd(pr / (gb / 1000), 20, 2500, 'TB', p, cohortMedian) : null;
    return gb >= 250 && gb <= 30000 ? bnd(pr / (gb / 1000), 8, 600, 'TB', p, cohortMedian) : gb >= 120 && gb < 250 ? bnd(pr / (gb / 100), 0.8, 60, '100GB', p, cohortMedian) : null;
  }
  if (p === 'ram' && specs.ramGb && !specs.ramAmbiguous) return bnd(pr / specs.ramGb, 0.8, 25, 'GB', p, cohortMedian);
  if (p === 'psu' && specs.watts) return bnd(pr / (specs.watts / 100), 5, 45, '100W', p, cohortMedian);
  if (p === 'battery' && specs.wh) return bnd(pr / (specs.wh / 10), 1.5, 45, '10Wh', p, cohortMedian);
  if (p === 'fmcg') return specs.weightKg > 0 ? bnd(pr / specs.weightKg, 0.2, 500, 'kg', p, cohortMedian) : specs.volumeL > 0 ? bnd(pr / specs.volumeL, 0.2, 500, 'L', p, cohortMedian) : null;
  return null;
}

const FM = Object.fromEntries('storage:Память:10 ram:ОЗУ:9 ddr:Тип:8 vram:VRAM:8 diagonal:Экран:8 refresh:Гц:7 panel:Матрица:7 watts:Вт:7 res:Разр.:6 speed:МГц:6 efficiency:80+:6 cl:CL:5 formFactor:Форм.:5 interface:Интерф.:5 cellular:Связь:5 packaging:Компл.:4 pack:Упак.:3'.split(' ').map((x) => { const [k, l, p] = x.split(':'); return [k, [l, +p]]; }));
const FN = /(\d+(?:\.\d+)?)\s*(tb|gb|mhz|hz|w|")?/i;
const cmpF = (a, b) => { const ma = FN.exec(a), mb = FN.exec(b), na = ma ? +ma[1] * ((ma[2] || '').toLowerCase() === 'tb' ? 1000 : 1) : null, nb = mb ? +mb[1] * ((mb[2] || '').toLowerCase() === 'tb' ? 1000 : 1) : null; return na !== null && nb !== null && na !== nb ? na - nb : String(a).localeCompare(String(b)); };
const selE = (sel) => { if (!sel) return []; const o = []; for (const [k, v] of sel instanceof Map ? sel.entries() : Object.entries(sel)) { const set = v instanceof Set ? v : Array.isArray(v) ? new Set(v.filter(Boolean)) : null; if (set && set.size) o.push([k, set]); } return o; };

export function matchesSelectedFacets(item, selectedFacets, excludeKey = null) {
  const f = item?._specs?.facets;
  for (const [k, set] of selE(selectedFacets)) if (k !== excludeKey && (!f || !f[k] || !set.has(f[k]))) return false;
  return true;
}

export function buildFacetGroups(items, selectedFacets = null) {
  const act = new Map(selE(selectedFacets));
  if (!Array.isArray(items) || (items.length < 2 && act.size === 0)) return [];
  const tot = items.length, stm = new Map();
  for (const it of items) { const f = it?._specs?.facets; if (!f) continue; for (const k in f) if (f[k]) { let st = stm.get(k); if (!st) { st = { n: 0, vals: new Set() }; stm.set(k, st); } st.n++; st.vals.add(f[k]); } }
  for (const [k] of act) if (!stm.has(k)) stm.set(k, { n: 0, vals: new Set() });
  const cands = [];
  for (const [key, st] of stm) {
    const cov = tot > 0 ? st.n / tot : 0, isAct = act.has(key);
    if (!isAct && (cov < 0.25 || st.vals.size < 2 || st.vals.size > 12)) continue;
    const [label, prio] = FM[key] || [key, 1];
    cands.push({ key, label, prio, cov, vals: st.vals, isAct });
  }
  cands.sort((a, b) => (b.isAct - a.isAct) || (b.prio - a.prio) || (b.cov - a.cov));
  return cands.slice(0, 5).map((g) => {
    const cnt = new Map(), sel = act.get(g.key) || null;
    for (const v of g.vals) cnt.set(v, 0);
    if (sel) for (const v of sel) if (!cnt.has(v)) cnt.set(v, 0);
    for (const it of items) if (matchesSelectedFacets(it, selectedFacets, g.key)) { const v = it?._specs?.facets?.[g.key]; if (v) cnt.set(v, (cnt.get(v) || 0) + 1); }
    const options = [...cnt.entries()].filter(([v, c]) => c > 0 || (sel && sel.has(v))).sort(([a], [b]) => cmpF(a, b)).map(([value, count]) => ({ value, count, selected: Boolean(sel && sel.has(value)) }));
    return { key: g.key, label: g.label, coverage: r2(g.cov), options };
  }).filter((g) => g.options.length >= 2 || act.has(g.key));
}
