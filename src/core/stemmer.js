// Pre-diacritic LV (Lucene Kreslins) & RU (Snowball RV) stemmer, UTS #39 homoglyphs & O(L) OSA <= 1.
// Zero deps, zero ES2018 lookbehinds (Safari iOS 15+ safe).

export const PROTECTED_BRAND_SET = new Set('apple iphone airpods ipad macbook magsafe samsung galaxy lenovo xiaomi redmi kingston corsair crucial gskill canon canyon nikon sony asus acer dell msi gigabyte asrock palit zotac pny razer logitech steelseries garmin etteri screenor spigen ugreen baseus anker mikrotik ubiquiti tp-link tplink bosch makita dewalt philips dyson smeg casio seiko tissot nvidia geforce radeon ryzen intel core ultra amd lg hp benq aoc viewsonic keychron sandisk seagate wd kioxia lexar'.split(' '));

const mp = (s) => { const m = Object.create(null); for (let i = 0; i < s.length; i += 2) m[s[i]] = s[i + 1]; return m; };
const C2L = mp('АAВBСCЕEНHКKМMОOРPТTХXІIЅSаaсcеeоoрpхxуyіiѕs'), L2C = mp('AАBВCСEЕHНKКMМOОPРTТXХaаcсeеoоpрxхyу');
const DIA = mp('āačcēeģgīiķkļlņnšsūužzäaöoüuõoáaéeíióoúuñnłlśsćcźzżząaęeёе');
const sDia = (s) => { let o = ''; for (let i = 0; i < s.length; i++) o += DIA[s[i]] ?? s[i]; return o; };
const hDig = (s) => { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c > 47 && c < 58) return true; } return false; };

export function repairMixedScript(text) {
  if (!text) return '';
  return String(text).normalize('NFC').replace(/[A-Za-z\u00C0-\u017F\u0400-\u04FF0-9]+/g, (t) => {
    let l = 0, y = 0, d = 0, o = '';
    for (let i = 0; i < t.length; i++) {
      const c = t.charCodeAt(i);
      if (c > 47 && c < 58) d++;
      else if ((c > 64 && c < 91) || (c > 96 && c < 123) || (c > 191 && c < 384)) l++;
      else if ((c > 1039 && c < 1104) || c === 1025 || c === 1105 || c === 1030 || c === 1110 || c === 1029 || c === 1109) y++;
    }
    if (!l || !y) return t;
    const m = d || l >= y ? C2L : L2C;
    for (let i = 0; i < t.length; i++) o += m[t[i]] ?? t[i];
    return o;
  });
}

const LV_A = 'ajiem30 ajai30 ajam20 ajām20 ajos20 ajās20 iem21 ajā20 ais20 ai20 am20 ām20 as20 ās20 ei20 ēm20 es20 ēs20 ie20 ij20 im20 īm20 is20 īs20 os21 us21 ūs20 a11 ā10 e10 ē10 i11 ī10 o10 s10 š10 u11'.split(' ').map((e) => [e.slice(0, -2), +e[e.length - 2], e[e.length - 1] === '1']);
const LV_U = 'šņ:sn žņ:zn šļ:sl žļ:zl ļņ:ln ļļ:ll ņņ:nn ieš:iet dž:dz pj:p bj:b mj:m vj:v č:c ļ:l ņ:n š:s ž:z ķ:k ģ:g'.split(' ').map((e) => e.split(':'));
const LV_V = 'aeiouāēīū', RU_V = 'аеиоуыэюя';

export function latvianStem(word) {
  if (!word) return '';
  const w = String(word).normalize('NFC').toLowerCase(), s = sDia(w);
  if (w.length < 5 || hDig(w) || PROTECTED_BRAND_SET.has(s)) return s;
  let vc = 0;
  for (let i = 0; i < w.length; i++) if (LV_V.includes(w[i])) vc++;
  for (const [fx, mv, pal] of LV_A) if (vc > mv && w.endsWith(fx) && w.length - fx.length > 2) {
    let st = w.slice(0, -fx.length);
    if (pal) for (const [f, t] of LV_U) if (st.endsWith(f) && st.length - f.length + t.length > 2) { st = st.slice(0, -f.length) + t; break; }
    return sDia(st);
  }
  return s;
}

const RP1 = /(а|я)(?:вшись|вши|в)$/, RP2 = /(?:ившись|ывшись|ивши|ывши|ив|ыв)$/, RPT1 = /(а|я)(?:ем|нн|вш|ющ|щ)$/, RPT2 = /(?:ивш|ывш|ующ)$/;
const RADJ = /(?:ими|ыми|его|ого|ему|ому|ее|ие|ые|ое|ей|ий|ый|ой|ем|им|ым|ом|их|ых|ую|юю|ая|яя|ою|ею)$/;
const RV1 = /(а|я)(?:ете|йте|ешь|нно|ла|на|ли|ем|ло|но|ет|ют|ны|ть|й|л|н)$/;
const RV2 = /(?:ейте|уйте|ила|ыла|ена|ите|или|ыли|ило|ыло|ено|ует|уют|ены|ить|ыть|ишь|ей|уй|ил|ыл|им|ым|ен|ят|ит|ыт|ую|ю)$/;
const RN = /(?:иями|ями|ами|ией|иям|ием|иях|ев|ов|ие|ье|еи|ии|ей|ой|ий|ям|ем|ам|ом|ах|ях|ию|ью|ия|ья|о|у|ы|ь|ю|я|а|е|и|й)$/;
const rReg = (w, st) => { let v = 0; for (let i = st; i < w.length; i++) { if (RU_V.includes(w[i])) v = 1; else if (v) return i + 1; } return w.length; };

export function russianStem(word) {
  if (!word) return '';
  const w = String(word).normalize('NFC').toLowerCase().replace(/ё/g, 'е');
  if (w.length < 4 || hDig(w) || !/[а-я]/.test(w)) return w;
  let rv = -1;
  for (let i = 0; i < w.length; i++) if (RU_V.includes(w[i])) { rv = i + 1; break; }
  if (rv < 0 || rv >= w.length) return w;
  const r2 = Math.max(0, rReg(w, rReg(w, 0)) - rv), h = w.slice(0, rv);
  let t = w.slice(rv);
  const sub = (re, r) => { const n = t.replace(re, r); if (n !== t && h.length + n.length > 2) { t = n; return true; } return false; };
  if (!sub(RP1, '$1') && !sub(RP2, '')) {
    sub(/(?:ся|сь)$/, '');
    if (sub(RADJ, '')) { if (!sub(RPT1, '$1')) sub(RPT2, ''); } else if (!sub(RV1, '$1') && !sub(RV2, '')) sub(RN, '');
  }
  sub(/и$/, '');
  if (t.length > r2) { const s = t.slice(r2), n = s.replace(/(?:ость|ост)$/, ''); if (n !== s && h.length + r2 + n.length > 2) t = t.slice(0, r2) + n; }
  if (!sub(/нн$/, 'н')) { if (sub(/(?:ейше|ейш)$/, '')) sub(/нн$/, 'н'); else sub(/ь$/, ''); }
  return h + t;
}

export function stemToken(rawWord) {
  if (!rawWord) return '';
  const w = String(rawWord).normalize('NFC').toLowerCase().trim(), s = sDia(w);
  if (!s || s.length < 4 || hDig(s) || PROTECTED_BRAND_SET.has(s)) return s;
  if (/[а-яё]/.test(w)) return russianStem(w);
  return w.length > 4 && /[a-zāčēģīķļņšūž]/.test(w) ? latvianStem(w) : s;
}

export function isOsaLe1(a, b) {
  const la = a.length, lb = b.length, d = la - lb;
  if (d > 1 || d < -1) return false;
  if (a === b) return true;
  let i = 0;
  for (const mn = la < lb ? la : lb; i < mn && a.charCodeAt(i) === b.charCodeAt(i); i++);
  if (!d) {
    const tr = i + 1 < la && a.charCodeAt(i) === b.charCodeAt(i + 1) && a.charCodeAt(i + 1) === b.charCodeAt(i);
    for (let k = i + (tr ? 2 : 1); k < la; k++) if (a.charCodeAt(k) !== b.charCodeAt(k)) return false;
    return true;
  }
  const sh = d < 0 ? a : b, lo = d < 0 ? b : a;
  for (let k = i; k < sh.length; k++) if (sh.charCodeAt(k) !== lo.charCodeAt(k + 1)) return false;
  return true;
}

export function isFuzzySafePair(q, t) {
  if (!q || !t) return false;
  const lq = q.length, lt = t.length;
  if (lq < 5 || lt < 5 || lq - lt > 1 || lt - lq > 1 || hDig(q) || hDig(t)) return false;
  if ((lq === 5 || lt === 5) && q.charCodeAt(0) !== t.charCodeAt(0) && !(q.charCodeAt(0) === t.charCodeAt(1) && q.charCodeAt(1) === t.charCodeAt(0))) return false;
  return !(q !== t && PROTECTED_BRAND_SET.has(q) && PROTECTED_BRAND_SET.has(t));
}
