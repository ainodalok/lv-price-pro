// Two-level PTAC open-data matcher (Domain + Legal Entity Reģ.nr.) with 90-day freshness decay.
// Neutral, factual attribution to official PTAC public registers (data.gov.lv CC0 1.0).
// Zero external dependencies, zero ES2018 lookbehinds (Safari iOS 15+ safe).

import { PTAC_SNAPSHOT } from '../data/ptacSnapshot.js';
import { canonicalShop } from './shopNormalizer.js';

const STALE_THRESHOLD_DAYS = 90;

const VIOLATION_RU_MAP = {
  unfair_practice: 'недобросовестная коммерческая практика',
  no_trader_info: 'отсутствует информация о продавце и контактах',
  other_noncompliance: 'иное несоответствие требованиям',
  preventive_notice: 'превентивное предупреждение PTAC',
};

function formatViolationRu(code) {
  if (!code || typeof code !== 'string') return VIOLATION_RU_MAP.preventive_notice;
  const parts = code
    .split(',')
    .map((c) => VIOLATION_RU_MAP[c.trim()] || '')
    .filter(Boolean);
  return parts.length > 0 ? parts.join('; ') : VIOLATION_RU_MAP.preventive_notice;
}

function normalizeRawDomain(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, '')
    .replace(/^\/+/, '');
  if (!s) return '';
  // Extract Salidzini /veikals/<slug> or KurPirkt ?shop=<slug> if a profile URL was passed
  const salM = s.match(/\/veikals\/([^/?#]+)/i);
  if (salM && salM[1]) {
    try {
      s = decodeURIComponent(salM[1]).toLowerCase();
    } catch {
      s = salM[1].toLowerCase();
    }
  } else {
    const kpM = s.match(/[?&]shop=([^&#]+)/i);
    if (kpM && kpM[1]) {
      try {
        s = decodeURIComponent(kpM[1].replace(/\+/g, ' ')).toLowerCase();
      } catch {
        s = kpM[1].toLowerCase();
      }
    } else {
      s = s.split(/[/?#]/, 1)[0].split(':', 1)[0];
    }
  }
  while (s.startsWith('www.')) s = s.slice(4);
  return s.replace(/^\.+|\.+$/g, '').trim();
}

function cleanLvRegNr(regNr) {
  if (regNr == null) return '';
  const digits = String(regNr).trim().replace(/^LV/i, '').replace(/[^0-9]/g, '');
  return /^[45]\d{10}$/.test(digits) ? digits : '';
}

function buildBlacklistResult(regNr, entry, snapshotDate, snapshotAgeDays, isStaleSnapshot) {
  const legalName = entry?.name || regNr;
  const docDate = entry?.date || null;
  const sources = PTAC_SNAPSHOT.sources || {};
  const registryUrl = sources.registryUrl || 'https://registri.ptac.gov.lv/';
  const datasetUrl = sources.blacklistUrl || 'https://data.gov.lv/dati/lv/dataset/melnais-saraksts';

  const datePart = docDate ? `, решение от ${docDate}` : '';
  const staleNote = isStaleSnapshot
    ? ' (Локальный срез старше 90 дней — обязательно перепроверьте актуальный статус.)'
    : '';
  const summaryRu =
    `По данным публичного реестра PTAC «Melnais saraksts» (срез от ${snapshotDate}), ` +
    `коммерсант ${legalName} (рег. № ${regNr}${datePart}) был включён в список в связи с ` +
    `неисполненным решением Комиссии по разрешению потребительских споров. ` +
    `Проверьте актуальный статус на registri.ptac.gov.lv.${staleNote}`;

  return {
    kind: 'blacklist',
    badgeLabel: 'Реестр PTAC',
    title: 'PTAC «Melnais saraksts»',
    summaryRu,
    regNr,
    legalName,
    docNo: null,
    docDate,
    violation: 'Неисполненное решение Комиссии по разрешению потребительских споров',
    snapshotDate,
    snapshotAgeDays,
    isStaleSnapshot,
    registryUrl,
    datasetUrl,
  };
}

function buildSuspiciousResult(domain, entry, snapshotDate, snapshotAgeDays, isStaleSnapshot) {
  const docNo = entry?.docNo || null;
  const docDate = entry?.docDate || null;
  const violation = formatViolationRu(entry?.code);
  const sources = PTAC_SNAPSHOT.sources || {};
  const registryUrl = sources.registryUrl || 'https://registri.ptac.gov.lv/';
  const datasetUrl =
    sources.suspiciousUrl || 'https://data.gov.lv/dati/lv/dataset/aizdomigie-interneta-un-sazinas-objekti';

  const docBits = [];
  if (docNo) docBits.push(`док. № ${docNo}`);
  if (docDate) docBits.push(`от ${docDate}`);
  const docPart = docBits.length > 0 ? `, ${docBits.join(' ')}` : '';
  const staleNote = isStaleSnapshot
    ? ' (Локальный срез старше 90 дней — обязательно перепроверьте актуальный статус.)'
    : '';
  const summaryRu =
    `По данным публичного реестра PTAC «Aizdomīgie interneta un saziņas objekti» ` +
    `(срез от ${snapshotDate}${docPart}), в отношении ресурса ${domain} опубликовано ` +
    `превентивное уведомление PTAC (${violation}). ` +
    `Проверьте актуальный статус на registri.ptac.gov.lv.${staleNote}`;

  return {
    kind: 'suspicious',
    badgeLabel: 'Уведомление PTAC',
    title: 'PTAC «Aizdomīgie interneta un saziņas objekti»',
    summaryRu,
    regNr: null,
    legalName: null,
    docNo,
    docDate,
    violation,
    snapshotDate,
    snapshotAgeDays,
    isStaleSnapshot,
    registryUrl,
    datasetUrl,
  };
}

/**
 * Match a merchant against bundled PTAC public datasets.
 * - Level 1 (O(1) sync): suspiciousByDomain & blacklistByDomain
 * - Level 2 (O(1) sync when regNr known): blacklistByRegNr
 * Returns null if no match, or a structured neutral-factual match descriptor.
 */
export function matchPtacShop(shopName, shopUrl = '', regNr = null, nowMs = Date.now()) {
  if (!PTAC_SNAPSHOT || typeof PTAC_SNAPSHOT !== 'object') return null;

  const snapshotDate = String(PTAC_SNAPSHOT.snapshotDate || '');
  const snapTs = snapshotDate ? Date.parse(`${snapshotDate}T00:00:00Z`) : NaN;
  const ageFloat = Number.isFinite(snapTs) ? (nowMs - snapTs) / 86400000 : Infinity;
  const snapshotAgeDays = Number.isFinite(ageFloat) ? Math.max(0, Math.floor(ageFloat)) : 999;
  const isStaleSnapshot = ageFloat > STALE_THRESHOLD_DAYS;

  const suspiciousByDomain = PTAC_SNAPSHOT.suspiciousByDomain || {};
  const blacklistByRegNr = PTAC_SNAPSHOT.blacklistByRegNr || {};
  const blacklistByDomain = PTAC_SNAPSHOT.blacklistByDomain || {};

  const domainCandidates = [];
  const canon = canonicalShop(shopName, shopUrl);
  if (canon) domainCandidates.push(canon);
  const rawNameDom = normalizeRawDomain(shopName);
  if (rawNameDom && !domainCandidates.includes(rawNameDom)) domainCandidates.push(rawNameDom);
  if (shopUrl && !/\/out\.php(?:[?#]|$)/i.test(shopUrl)) {
    const rawUrlDom = normalizeRawDomain(shopUrl);
    if (rawUrlDom && !domainCandidates.includes(rawUrlDom)) domainCandidates.push(rawUrlDom);
  }

  // Level 1a: Direct blacklistByDomain match (e.g. vienmer.lv)
  for (const dom of domainCandidates) {
    const matchedReg = blacklistByDomain[dom];
    if (matchedReg && blacklistByRegNr[matchedReg]) {
      return buildBlacklistResult(
        matchedReg,
        blacklistByRegNr[matchedReg],
        snapshotDate,
        snapshotAgeDays,
        isStaleSnapshot
      );
    }
  }

  // Level 2: Legal entity Reģ.nr. match in Melnais saraksts
  const cleanReg = cleanLvRegNr(regNr);
  if (cleanReg && blacklistByRegNr[cleanReg]) {
    return buildBlacklistResult(
      cleanReg,
      blacklistByRegNr[cleanReg],
      snapshotDate,
      snapshotAgeDays,
      isStaleSnapshot
    );
  }

  // Level 1b: Direct suspiciousByDomain match (Aizdomīgie objekti)
  for (const dom of domainCandidates) {
    if (suspiciousByDomain[dom]) {
      return buildSuspiciousResult(
        dom,
        suspiciousByDomain[dom],
        snapshotDate,
        snapshotAgeDays,
        isStaleSnapshot
      );
    }
  }

  return null;
}
