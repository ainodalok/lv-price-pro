#!/usr/bin/env python3
"""
Synchronize official PTAC (Consumer Rights Protection Centre of Latvia) open datasets
from data.gov.lv via CKAN Action API into a compact, deterministic, GDPR-sanitized
ES module: src/data/ptacSnapshot.js.

Zero external dependencies (Python 3.10+ stdlib only).
License of upstream datasets: CC0 1.0 (https://data.gov.lv/).
"""

from __future__ import annotations

import csv
import datetime as dt
import io
import json
import re
import sys
import unicodedata
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
OUT_PATH = ROOT / "src" / "data" / "ptacSnapshot.js"

CKAN_BASE = "https://data.gov.lv/dati/api/3/action"
SUSPICIOUS_SLUG = "aizdomigie-interneta-un-sazinas-objekti"
BLACKLIST_SLUG = "melnais-saraksts"

SOURCES = {
    "suspiciousUrl": f"https://data.gov.lv/dati/lv/dataset/{SUSPICIOUS_SLUG}",
    "blacklistUrl": f"https://data.gov.lv/dati/lv/dataset/{BLACKLIST_SLUG}",
    "registryUrl": "https://registri.ptac.gov.lv/",
}

USER_AGENT = "lv-price-pro-ptac-sync/1.4.0 (+https://github.com/ainodalok/lv-price-pro)"
HTTP_TIMEOUT = 30
PAGE_LIMIT = 5000
MAX_SNAPSHOT_BYTES = 100 * 1024

LV_REGNR_RE = re.compile(r"^[45]\d{10}$")
DOMAIN_RE = re.compile(
    r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,24}$"
)
DOMAIN_IN_TEXT_RE = re.compile(
    r"(?:https?://)?(?:www\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,24})(?::\d+)?(?:/[^\s;,)\"'>]*)?",
    re.IGNORECASE,
)
LEGAL_FORM_RE = re.compile(
    r"\b(?:SIA|AS|UAB|O[ÜU]|KS|PS|Sabiedr[iī]ba\s+ar\s+ierobe[zž]otu\s+atbild[iī]bu|Akciju\s+sabiedr[iī]ba|Biedr[iī]ba|Kooperat[iī]v[aā])\b",
    re.IGNORECASE,
)
INDIVIDUAL_FORM_RE = re.compile(
    r"(?:^|[\s,;(])(?:IK|Individu[aā]lais\s+komersants|Pa[sš]nodarbin[aā]t[aā]is)(?=$|[\s.,;:)\"«„])",
    re.IGNORECASE,
)
LEGAL_NAME_DOMAIN_RE = re.compile(
    r"(?:^|[\s\"«„'(])(?:https?://)?(?:www\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:lv|eu|com|net|org|lt|ee|de|co|shop|store|online|info|biz|io|me|pro|site|club|tech|app|dev|xyz|pl|fi|se|dk|uk|nl))(?=$|[\s\"»”'),;/])",
    re.IGNORECASE,
)


def strip_diacritics(text: str) -> str:
    nfd = unicodedata.normalize("NFD", text.lower())
    return "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn")


def http_get_bytes(url: str) -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json, text/csv, */*",
        },
    )
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as resp:
        return resp.read()


def http_get_json(url: str) -> dict[str, Any]:
    raw = http_get_bytes(url)
    return json.loads(raw.decode("utf-8"))


def parse_iso_date(val: Any) -> str:
    if val is None:
        return ""
    s = str(val).strip()
    if not s:
        return ""
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", s)
    if m:
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
    m2 = re.match(r"^(\d{2})\.(\d{2})\.(\d{4})", s)
    if m2:
        return f"{m2.group(3)}-{m2.group(2)}-{m2.group(1)}"
    return ""


def discover_csv_resource(slug: str) -> tuple[dict[str, Any], str]:
    """Query CKAN package_show and dynamically discover the latest CSV resource."""
    url = f"{CKAN_BASE}/package_show?id={urllib.parse.quote(slug)}"
    payload = http_get_json(url)
    if not payload.get("success") or "result" not in payload:
        raise RuntimeError(f"CKAN package_show failed for {slug}")
    pkg = payload["result"]
    resources = pkg.get("resources") or []
    csv_resources = [
        r for r in resources
        if (r.get("format") or "").strip().upper() == "CSV"
        or str(r.get("url") or "").lower().endswith(".csv")
    ]
    if not csv_resources:
        raise RuntimeError(f"No CSV resource found in CKAN dataset {slug}")

    # Prefer datastore_active CSV with most recent last_modified
    csv_resources.sort(
        key=lambda r: (
            1 if r.get("datastore_active") else 0,
            str(r.get("last_modified") or r.get("created") or ""),
        ),
        reverse=True,
    )
    chosen = csv_resources[0]
    mod_date = (
        parse_iso_date(chosen.get("last_modified"))
        or parse_iso_date(pkg.get("metadata_modified"))
        or dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
    )
    return chosen, mod_date


def fetch_resource_rows(resource: dict[str, Any]) -> list[dict[str, Any]]:
    """Prefer CKAN datastore_search with offset pagination; fallback to CSV download."""
    rid = resource.get("id")
    if rid and resource.get("datastore_active", True):
        try:
            records: list[dict[str, Any]] = []
            offset = 0
            while True:
                ds_url = (
                    f"{CKAN_BASE}/datastore_search"
                    f"?resource_id={urllib.parse.quote(str(rid))}"
                    f"&limit={PAGE_LIMIT}&offset={offset}"
                )
                payload = http_get_json(ds_url)
                if not payload.get("success") or "result" not in payload:
                    raise RuntimeError("datastore_search returned success=false")
                res = payload["result"]
                batch = res.get("records") or []
                records.extend(batch)
                total = int(res.get("total", len(records)))
                if not batch or len(records) >= total:
                    break
                offset += len(batch)
            return records
        except Exception as exc:
            print(f"[sync_ptac] datastore_search fallback to CSV for {rid}: {exc}", file=sys.stderr)

    csv_url = resource.get("url")
    if not csv_url:
        raise RuntimeError(f"Resource {rid} has neither datastore nor download URL")
    raw_csv = http_get_bytes(csv_url).decode("utf-8-sig")
    return list(csv.DictReader(io.StringIO(raw_csv)))


def find_field(field_names: list[str], *needles: str) -> str | None:
    """Case/diacritic-insensitive header introspection."""
    norm_map = [(name, strip_diacritics(name)) for name in field_names]
    for needle in needles:
        n_clean = strip_diacritics(needle)
        for orig, norm in norm_map:
            if n_clean in norm:
                return orig
    return None


def normalize_domain_candidate(raw: str) -> str | None:
    if not raw:
        return None
    s = raw.strip().strip(".,;:!?\"'<>()[]{}").lower()
    if not s or "@" in s:
        return None
    s = re.sub(r"^https?://", "", s)
    s = s.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
    s = s.split(":", 1)[0]
    s = s.strip(".")
    while s.startswith("www."):
        s = s[4:]
    if not s or len(s) > 253:
        return None
    # Reject bare IP addresses or phone-like numeric strings
    if re.fullmatch(r"[\d.+-]+", s):
        return None
    if not DOMAIN_RE.fullmatch(s):
        return None
    return s


def extract_domains_from_object_field(raw_text: Any) -> list[str]:
    if not raw_text:
        return []
    text = str(raw_text)
    found: list[str] = []
    seen: set[str] = set()

    # Strip email addresses before extracting domains so email hosts are never misread
    cleaned = re.sub(r"\S+@\S+", " ", text)
    for m in DOMAIN_IN_TEXT_RE.finditer(cleaned):
        dom = normalize_domain_candidate(m.group(1))
        if dom and dom not in seen:
            seen.add(dom)
            found.append(dom)
    return found


def map_violation_code(raw_violation: Any) -> str:
    norm = strip_diacritics(str(raw_violation or "").strip())
    if not norm:
        return "preventive_notice"
    codes: list[str] = []
    if "negodig" in norm:
        codes.append("unfair_practice")
    if "nav informacija" in norm or "tirgotaj" in norm or "kontakt" in norm:
        codes.append("no_trader_info")
    if "neatbilst" in norm:
        codes.append("other_noncompliance")
    if not codes:
        codes.append("preventive_notice")
    return ",".join(codes)


def process_suspicious(rows: list[dict[str, Any]]) -> dict[str, dict[str, str]]:
    if not rows:
        return {}
    fields = list(rows[0].keys())
    col_obj = find_field(fields, "objekts", "adrese", "vietne", "domain")
    col_viol = find_field(fields, "parkapum", "violation")
    col_doc_no = find_field(fields, "dokumenta numurs", "numurs", "doc")
    col_doc_date = find_field(fields, "dokumenta registracijas datums", "datums", "date")

    if not col_obj:
        raise RuntimeError(f"Could not locate object/address column in suspicious dataset: {fields}")

    by_domain: dict[str, dict[str, str]] = {}
    for row in rows:
        domains = extract_domains_from_object_field(row.get(col_obj))
        if not domains:
            continue
        doc_no = str(row.get(col_doc_no) or "").strip() if col_doc_no else ""
        doc_date = parse_iso_date(row.get(col_doc_date)) if col_doc_date else ""
        code = map_violation_code(row.get(col_viol) if col_viol else "")

        entry = {"docNo": doc_no, "docDate": doc_date, "code": code}
        for dom in domains:
            prev = by_domain.get(dom)
            if prev is None or (entry["docDate"], entry["docNo"]) >= (prev["docDate"], prev["docNo"]):
                by_domain[dom] = entry

    return dict(sorted(by_domain.items()))


def clean_reg_nr(raw: Any) -> str:
    if raw is None:
        return ""
    s = str(raw).strip().upper()
    if s.startswith("LV"):
        s = s[2:].strip()
    digits = re.sub(r"[^0-9]", "", s)
    return digits


def process_blacklist(
    rows: list[dict[str, Any]],
) -> tuple[dict[str, dict[str, str]], dict[str, str], int]:
    if not rows:
        return {}, {}, 0
    fields = list(rows[0].keys())
    col_name = find_field(fields, "komersanta nosaukums", "nosaukums", "name")
    col_reg = find_field(fields, "registracijas numurs", "reg", "nr")
    col_type = find_field(fields, "komersanta veids", "veids", "type")
    col_date = find_field(fields, "lemuma datums", "datums", "date")

    if not col_name or not col_reg:
        raise RuntimeError(f"Could not locate required columns in melnais-saraksts: {fields}")

    by_reg: dict[str, dict[str, str]] = {}
    by_domain: dict[str, str] = {}
    skipped_gdpr = 0

    for row in rows:
        veids = strip_diacritics(str(row.get(col_type) or "").strip()) if col_type else ""
        # Strict GDPR exclusion: never store physical persons / IK
        if "fizisk" in veids or "individual" in veids:
            skipped_gdpr += 1
            continue

        reg_nr = clean_reg_nr(row.get(col_reg))
        if not LV_REGNR_RE.fullmatch(reg_nr):
            skipped_gdpr += 1
            continue

        name = re.sub(r"\s+", " ", str(row.get(col_name) or "")).strip()
        if not name:
            skipped_gdpr += 1
            continue

        # Strict GDPR guard: exclude IK / sole proprietors and entries without legal entity form
        if INDIVIDUAL_FORM_RE.search(name) or not LEGAL_FORM_RE.search(name):
            skipped_gdpr += 1
            continue

        dec_date = parse_iso_date(row.get(col_date)) if col_date else ""
        prev = by_reg.get(reg_nr)
        if prev is None or dec_date >= prev["date"]:
            by_reg[reg_nr] = {"name": name, "date": dec_date}

        # Direct domain fallback when a real domain appears inside legal name (e.g. SIA "vienmer.lv")
        for m in LEGAL_NAME_DOMAIN_RE.finditer(name):
            dom = normalize_domain_candidate(m.group(1))
            if dom:
                by_domain[dom] = reg_nr

    return dict(sorted(by_reg.items())), dict(sorted(by_domain.items())), skipped_gdpr


def render_js_module(snapshot: dict[str, Any]) -> str:
    payload = json.dumps(snapshot, ensure_ascii=False, indent=2, sort_keys=False)
    return (
        "// Auto-generated by scripts/sync_ptac.py from official PTAC open datasets on data.gov.lv (CC0 1.0).\n"
        "// Do not hand-edit; run `python scripts/sync_ptac.py` to refresh.\n\n"
        f"export const PTAC_SNAPSHOT = {payload};\n"
    )


def main() -> int:
    susp_res, susp_date = discover_csv_resource(SUSPICIOUS_SLUG)
    bl_res, bl_date = discover_csv_resource(BLACKLIST_SLUG)

    susp_rows = fetch_resource_rows(susp_res)
    bl_rows = fetch_resource_rows(bl_res)

    suspicious_by_domain = process_suspicious(susp_rows)
    blacklist_by_reg, blacklist_by_domain, skipped_gdpr = process_blacklist(bl_rows)

    snapshot_date = max(d for d in (susp_date, bl_date) if d) or dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")

    snapshot = {
        "snapshotDate": snapshot_date,
        "sources": SOURCES,
        "suspiciousByDomain": suspicious_by_domain,
        "blacklistByRegNr": blacklist_by_reg,
        "blacklistByDomain": blacklist_by_domain,
    }

    js_content = render_js_module(snapshot).replace("\r\n", "\n").replace("\r", "\n")
    encoded = js_content.encode("utf-8")
    if len(encoded) >= MAX_SNAPSHOT_BYTES:
        raise RuntimeError(
            f"Generated ptacSnapshot.js is too large: {len(encoded)} bytes (limit {MAX_SNAPSHOT_BYTES})"
        )

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_bytes(encoded)

    print(
        f"[sync_ptac] Wrote {OUT_PATH.relative_to(ROOT)} ({len(encoded):,} bytes) | "
        f"snapshotDate={snapshot_date} | "
        f"suspiciousRows={len(susp_rows)} -> domains={len(suspicious_by_domain)} | "
        f"blacklistRows={len(bl_rows)} -> uniqueRegNr={len(blacklist_by_reg)}, "
        f"blacklistDomains={len(blacklist_by_domain)}, gdprExcluded={skipped_gdpr}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
