#!/usr/bin/env python3
"""
LV Price Pro — Automated Release Gate.
Run before every release tag:
  python tests/release_gate.py

Verifies:
  1. Python syntax check (build.py, sign_amo.py, tests/test_server.py, scripts/sync_ptac.py if present)
  2. Fresh production build via build.py
  3. Manifest compliance (version parity, CWS <=132-char description, no host_permissions,
     boot.js at document_start + content.js at document_end, Firefox gecko.id == lv-price-pro@local.extension,
     gecko.update_url over HTTPS, data_collection_permissions == ["none"])
  4. Firefox self-hosted updates.json validity & schema
  5. Popup HTML version injection
  6. Strict static security / AMO / Safari iOS / ESM / Zero-Iframe audit across all dist JS bundles
     (including chromium/boot.js and firefox/boot.js)
  7. Userscript & .meta.js auto-update metadata invariants (@updateURL, @downloadURL, @run-at document-start, @noframes)
  8. PTAC snapshot schema validation (when src/data/ptacSnapshot.js is present)
  9. Shop hygiene (DEFAULT_SETTINGS does not pre-ban anete.lv; TRUSTED_LV_SHOPS excludes dead shops)
 10. Deterministic LF line endings across all dist text files and zip/xpi archives + BUILD_AMO.md in source zip
 11. v1.5.0 Intelligence modules combined size budget (< 40 KB unminified, when present)
 12. Virtual Scroller static hygiene checks (zero content-visibility, innerHTML, lookbehinds, unload)
"""

import datetime
import json
import py_compile
import re
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
EXPECTED_GECKO_ID = "lv-price-pro@local.extension"
EXPECTED_OPTIONAL_ORIGINS = [
    "https://www.salidzini.lv/*",
    "https://salidzini.lv/*",
    "https://www.kurpirkt.lv/*",
    "https://kurpirkt.lv/*",
]
PTAC_REGNR_RE = re.compile(r"^[45]\d{10}$")
SHA256_HASH_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
SCRIPT_TAG_RE = re.compile(r"<script\b([^>]*)>([\s\S]*?)</script>", re.IGNORECASE)

DANGEROUS_SINKS = [
    ("innerHTML", r"\.innerHTML\b"),
    ("outerHTML", r"\.outerHTML\b"),
    ("insertAdjacentHTML", r"\.insertAdjacentHTML\b"),
    ("document.write", r"\bdocument\.write(?:ln)?\s*\("),
    ("eval", r"\beval\s*\("),
    ("new Function", r"\bnew\s+Function\s*\("),
    ("createContextualFragment", r"\bcreateContextualFragment\s*\("),
]

DEAD_TRUSTED_SHOPS = ("elkor.lv", "cenuklubs.lv", "ff.lv")
TEXT_EXTS = {".js", ".json", ".html", ".css", ".md", ".py", ".txt"}


def strip_js_comments(code: str) -> str:
    """Strip // and /* */ comments while preserving quoted strings and template literals."""
    out: list[str] = []
    i = 0
    n = len(code)
    while i < n:
        ch = code[i]
        if ch in ("'", '"', "`"):
            quote = ch
            out.append(ch)
            i += 1
            while i < n:
                c = code[i]
                out.append(c)
                if c == "\\" and i + 1 < n:
                    out.append(code[i + 1])
                    i += 2
                    continue
                i += 1
                if c == quote:
                    break
            continue
        if ch == "/" and i + 1 < n and code[i + 1] == "/":
            nl = code.find("\n", i + 2)
            i = n if nl == -1 else nl
            continue
        if ch == "/" and i + 1 < n and code[i + 1] == "*":
            end = code.find("*/", i + 2)
            i = n if end == -1 else end + 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def extract_balanced_block(code: str, open_idx: int) -> str | None:
    """Extract a balanced {...} or [...] block starting at open_idx (ignoring strings & comments)."""
    opener = code[open_idx]
    closer = "}" if opener == "{" else "]"
    depth = 0
    i = open_idx
    n = len(code)
    while i < n:
        ch = code[i]
        if ch in ("'", '"', "`"):
            quote = ch
            i += 1
            while i < n:
                c = code[i]
                if c == "\\" and i + 1 < n:
                    i += 2
                    continue
                i += 1
                if c == quote:
                    break
            continue
        if ch == "/" and i + 1 < n and code[i + 1] == "/":
            nl = code.find("\n", i + 2)
            i = n if nl == -1 else nl + 1
            continue
        if ch == "/" and i + 1 < n and code[i + 1] == "*":
            end = code.find("*/", i + 2)
            i = n if end == -1 else end + 2
            continue
        if ch == opener:
            depth += 1
        elif ch == closer:
            depth -= 1
            if depth == 0:
                return code[open_idx : i + 1]
        i += 1
    return None


def extract_top_level_object_keys(obj_block: str) -> list[str]:
    """Extract top-level property keys from a comment-stripped JS object literal `{ ... }`."""
    clean = strip_js_comments(obj_block)
    keys: list[str] = []
    n = len(clean)
    if n < 2 or clean[0] != "{":
        return keys

    i = 1
    depth = 1
    expect_key = True

    while i < n and depth > 0:
        ch = clean[i]
        if ch in " \t\r\n":
            i += 1
            continue

        if depth == 1 and expect_key:
            if ch == "}":
                break
            if ch in ("'", '"'):
                quote = ch
                i += 1
                buf: list[str] = []
                while i < n:
                    c = clean[i]
                    if c == "\\" and i + 1 < n:
                        buf.append(clean[i + 1])
                        i += 2
                        continue
                    i += 1
                    if c == quote:
                        break
                    buf.append(c)
                keys.append("".join(buf))
            else:
                j = i
                while j < n and clean[j] not in ": \t\r\n,{}":
                    j += 1
                keys.append(clean[i:j])
                i = j
            while i < n and clean[i] in " \t\r\n":
                i += 1
            if i < n and clean[i] == ":":
                i += 1
            expect_key = False
            continue

        if ch in ("'", '"', "`"):
            quote = ch
            i += 1
            while i < n:
                c = clean[i]
                if c == "\\" and i + 1 < n:
                    i += 2
                    continue
                i += 1
                if c == quote:
                    break
            continue

        if ch in ("{", "[", "("):
            depth += 1
        elif ch in ("}", "]", ")"):
            depth -= 1
            if depth == 0:
                break
        elif ch == "," and depth == 1:
            expect_key = True
        i += 1

    return keys


def main() -> int:
    errors: list[str] = []

    def check(cond: bool, msg: str) -> None:
        if not cond:
            errors.append(msg)

    # 1. Python syntax checks
    py_files = ["build.py", "sign_amo.py", "tests/test_server.py"]
    if (ROOT / "scripts/sync_ptac.py").exists():
        py_files.append("scripts/sync_ptac.py")
    for pyf in py_files:
        try:
            py_compile.compile(str(ROOT / pyf), doraise=True)
        except py_compile.PyCompileError as exc:
            errors.append(f"Syntax error in {pyf}: {exc}")

    # 2. Fresh production build
    proc = subprocess.run([sys.executable, str(ROOT / "build.py")], cwd=str(ROOT), capture_output=True, text=True)
    if proc.returncode != 0:
        print(proc.stdout)
        print(proc.stderr, file=sys.stderr)
        errors.append(f"build.py exited with {proc.returncode}")
        return fail(errors)
    print(proc.stdout.strip())

    # Read expected version from build.py & constants.js
    constants_src = (ROOT / "src/core/constants.js").read_text("utf-8")
    build_ver_m = re.search(r'^VERSION\s*=\s*"([^"]+)"', (ROOT / "build.py").read_text("utf-8"), re.MULTILINE)
    const_ver_m = re.search(r"APP_VERSION\s*=\s*'([^']+)'", constants_src)
    version = build_ver_m.group(1) if build_ver_m else ""
    check(bool(version), "Could not parse VERSION from build.py")
    check(
        bool(const_ver_m and const_ver_m.group(1) == version),
        f"APP_VERSION ({const_ver_m.group(1) if const_ver_m else '?'}) != build.py VERSION ({version})",
    )

    # 3. Manifest & popup HTML checks
    for target in ("chromium", "firefox"):
        mpath = DIST / target / "manifest.json"
        check(mpath.exists(), f"Missing {mpath}")
        if mpath.exists():
            m = json.loads(mpath.read_text("utf-8"))
            desc = m.get("description", "")
            name = m.get("name", "")
            check(m.get("version") == version, f"{target} manifest version != {version}: {m.get('version')}")
            check(0 < len(name) <= 45, f"{target} name > 45 chars ({len(name)}): {name!r}")
            check(len(desc) <= 132, f"{target} description > 132 chars ({len(desc)})")
            check("host_permissions" not in m, f"{target} manifest must not request static host_permissions")
            check(
                m.get("optional_host_permissions") == EXPECTED_OPTIONAL_ORIGINS,
                f"{target} manifest optional_host_permissions mismatch: {m.get('optional_host_permissions')}",
            )
            check(
                "declarativeNetRequest" not in (m.get("permissions") or []),
                f"{target} manifest must not request declarativeNetRequest",
            )

            bg = m.get("background") or {}
            if target == "chromium":
                check(
                    bg.get("service_worker") == "background.js",
                    f"chromium manifest background.service_worker != 'background.js': {bg}",
                )
            else:
                check(
                    bg.get("scripts") == ["background.js"],
                    f"firefox manifest background.scripts != ['background.js']: {bg}",
                )

            cscripts = m.get("content_scripts", [])
            has_boot = any(
                "boot.js" in cs.get("js", []) and cs.get("run_at") == "document_start" for cs in cscripts
            )
            has_content = any(
                "content.js" in cs.get("js", []) and cs.get("run_at") == "document_end" for cs in cscripts
            )
            check(has_boot, f"{target} manifest missing boot.js at document_start")
            check(has_content, f"{target} manifest missing content.js at document_end")

            if target == "firefox":
                gecko = m.get("browser_specific_settings", {}).get("gecko", {})
                check(gecko.get("id") == EXPECTED_GECKO_ID, f"firefox gecko.id changed: {gecko.get('id')}")
                update_url = gecko.get("update_url", "")
                check(
                    isinstance(update_url, str) and update_url.startswith("https://"),
                    f"firefox gecko.update_url must start with https://: {update_url!r}",
                )
                check(
                    gecko.get("data_collection_permissions", {}).get("required") == ["none"],
                    f"firefox missing data_collection_permissions none: {gecko}",
                )

        for popup_name in ("popup.html", "permissions.html"):
            popup_html = DIST / target / "popup" / popup_name
            check(popup_html.exists(), f"Missing {popup_html}")
            if popup_html.exists():
                popup_raw = popup_html.read_bytes()
                check(b"\r" not in popup_raw, f"{target} popup/{popup_name} contains CRLF")
                popup_txt = popup_raw.decode("utf-8")
                check("{{VERSION}}" not in popup_txt, f"{target} popup/{popup_name} has unreplaced {{{{VERSION}}}}")
                check(f"v{version}" in popup_txt, f"{target} popup/{popup_name} missing v{version}")
                for sm in SCRIPT_TAG_RE.finditer(popup_txt):
                    attrs, body = sm.group(1), sm.group(2)
                    check(
                        bool(re.search(r"\bsrc\s*=", attrs, re.IGNORECASE)) and not body.strip(),
                        f"{target} popup/{popup_name} violates MV3 CSP (inline <script> detected)",
                    )

    # 4. Firefox self-hosted updates.json check
    updates_path = ROOT / "updates.json"
    check(updates_path.exists(), "Missing updates.json in repo root")
    if updates_path.exists():
        updates_raw = updates_path.read_bytes()
        check(b"\r" not in updates_raw, "updates.json contains CRLF")
        try:
            updates_data = json.loads(updates_raw.decode("utf-8"))
        except json.JSONDecodeError as exc:
            errors.append(f"updates.json is not valid JSON: {exc}")
            updates_data = {}
        addons = updates_data.get("addons") if isinstance(updates_data, dict) else None
        check(
            isinstance(addons, dict) and EXPECTED_GECKO_ID in addons,
            f"updates.json missing addons.{EXPECTED_GECKO_ID}",
        )
        if isinstance(addons, dict) and EXPECTED_GECKO_ID in addons:
            upd_list = addons[EXPECTED_GECKO_ID].get("updates")
            check(isinstance(upd_list, list) and len(upd_list) > 0, "updates.json updates array is empty")
            if isinstance(upd_list, list):
                for idx, entry in enumerate(upd_list):
                    check(isinstance(entry, dict), f"updates.json updates[{idx}] must be an object")
                    if not isinstance(entry, dict):
                        continue
                    link = entry.get("update_link", "")
                    check(
                        isinstance(link, str) and link.startswith("https://"),
                        f"updates.json updates[{idx}].update_link must start with https://",
                    )
                    uhash = entry.get("update_hash")
                    if uhash is not None:
                        check(
                            isinstance(uhash, str) and bool(SHA256_HASH_RE.match(uhash)),
                            f"updates.json updates[{idx}].update_hash malformed: {uhash!r}",
                        )

    # 5. Static JS security, Safari iOS lookbehind, ESM, Zero-Iframe, and LF checks
    js_files = [
        DIST / "chromium" / "boot.js",
        DIST / "chromium" / "content.js",
        DIST / "chromium" / "background.js",
        DIST / "chromium" / "popup" / "popup.js",
        DIST / "chromium" / "popup" / "permissions.js",
        DIST / "firefox" / "boot.js",
        DIST / "firefox" / "content.js",
        DIST / "firefox" / "background.js",
        DIST / "firefox" / "popup" / "popup.js",
        DIST / "firefox" / "popup" / "permissions.js",
        DIST / "userscript" / "lv-price-pro.user.js",
    ]
    zero_iframe_files = {
        DIST / "chromium" / "content.js",
        DIST / "firefox" / "content.js",
        DIST / "userscript" / "lv-price-pro.user.js",
    }
    for jf in js_files:
        check(jf.exists(), f"Missing {jf}")
        if not jf.exists():
            continue
        raw_bytes = jf.read_bytes()
        check(b"\r" not in raw_bytes, f"{jf.relative_to(DIST)} contains CRLF (breaks reproducible AMO Linux diff)")
        code = raw_bytes.decode("utf-8")
        for name, pat in DANGEROUS_SINKS:
            for m in re.finditer(pat, code):
                line_no = code[: m.start()].count("\n") + 1
                line_txt = code.splitlines()[line_no - 1].strip()
                errors.append(f"{jf.relative_to(DIST)}:{line_no} contains {name}: {line_txt[:100]}")
        for m in re.finditer(r"\(\?<[=!]", code):
            line_no = code[: m.start()].count("\n") + 1
            line_txt = code.splitlines()[line_no - 1].strip()
            errors.append(f"{jf.relative_to(DIST)}:{line_no} contains ES2018 lookbehind: {line_txt[:100]}")
        for m in re.finditer(r"^\s*(?:import|export)\s+", code, re.MULTILINE):
            line_no = code[: m.start()].count("\n") + 1
            line_txt = code.splitlines()[line_no - 1].strip()
            errors.append(f"{jf.relative_to(DIST)}:{line_no} leftover ESM: {line_txt[:100]}")
        if jf in zero_iframe_files:
            check(
                "lvpp-cf-iframe" not in code,
                f"{jf.relative_to(DIST)} violates Zero-Iframe invariant (contains 'lvpp-cf-iframe')",
            )
        for m in re.finditer(r"""addEventListener\s*\(\s*['"](?:unload|beforeunload)['"]|\bon(?:before)?unload\s*=""", code):
            line_no = code[: m.start()].count("\n") + 1
            line_txt = code.splitlines()[line_no - 1].strip()
            errors.append(f"{jf.relative_to(DIST)}:{line_no} contains BFCache-breaking unload listener: {line_txt[:100]}")

    # 6. Userscript & .meta.js auto-update invariants
    meta_path = DIST / "userscript" / "lv-price-pro.meta.js"
    us_path = DIST / "userscript" / "lv-price-pro.user.js"
    check(meta_path.exists(), f"Missing {meta_path}")
    if meta_path.exists():
        meta_raw = meta_path.read_bytes()
        check(b"\r" not in meta_raw, "userscript/lv-price-pro.meta.js contains CRLF")
        meta_txt = meta_raw.decode("utf-8")
        check(bool(re.search(r"^// @updateURL\s+https://\S+/lv-price-pro\.meta\.js\s*$", meta_txt, re.MULTILINE)), "lv-price-pro.meta.js missing @updateURL")
        check(bool(re.search(r"^// @downloadURL\s+https://\S+/lv-price-pro\.user\.js\s*$", meta_txt, re.MULTILINE)), "lv-price-pro.meta.js missing @downloadURL")
        check(bool(re.search(rf"^// @version\s+{re.escape(version)}\s*$", meta_txt, re.MULTILINE)), f"lv-price-pro.meta.js missing @version {version}")
        check(bool(re.search(r"^// @run-at\s+document-start\s*$", meta_txt, re.MULTILINE)), "lv-price-pro.meta.js missing @run-at document-start")
        check(
            "GM_xmlhttpRequest" not in meta_txt and "GM.xmlHttpRequest" not in meta_txt,
            "lv-price-pro.meta.js must NOT contain GM_xmlhttpRequest / GM.xmlHttpRequest",
        )

    if us_path.exists():
        us = us_path.read_text("utf-8")
        check("// @noframes" in us, "Userscript missing @noframes")
        check("GM_addValueChangeListener" in us, "Userscript missing @grant GM_addValueChangeListener")
        check(
            "GM_xmlhttpRequest" not in us and "GM.xmlHttpRequest" not in us,
            "Userscript must NOT contain GM_xmlhttpRequest / GM.xmlHttpRequest (Safari iOS ITP safety)",
        )
        check(bool(re.search(rf"^// @version\s+{re.escape(version)}\s*$", us, re.MULTILINE)), f"Userscript missing @version {version}")
        check(bool(re.search(r"^// @updateURL\s+https://\S+/lv-price-pro\.meta\.js\s*$", us, re.MULTILINE)), "Userscript missing @updateURL")
        check(bool(re.search(r"^// @downloadURL\s+https://\S+/lv-price-pro\.user\.js\s*$", us, re.MULTILINE)), "Userscript missing @downloadURL")
        check(bool(re.search(r"^// @run-at\s+document-start\s*$", us, re.MULTILINE)), "Userscript missing @run-at document-start")
        if meta_path.exists():
            check(us.startswith(meta_path.read_text("utf-8")), "Userscript header drifted from lv-price-pro.meta.js")

    # 7. PTAC snapshot validation (when present)
    ptac_path = ROOT / "src/data/ptacSnapshot.js"
    if ptac_path.exists():
        ptac_size = ptac_path.stat().st_size
        check(ptac_size < 100 * 1024, f"src/data/ptacSnapshot.js exceeds 100 KB ({ptac_size} bytes)")
        ptac_src = ptac_path.read_text("utf-8")
        snap_m = re.search(
            r"""(?:['"]snapshotDate['"]|\bsnapshotDate)\s*[:=]\s*['"](\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?)['"]""",
            ptac_src,
        )
        check(bool(snap_m), "src/data/ptacSnapshot.js missing ISO snapshotDate")
        if snap_m:
            iso_val = snap_m.group(1)
            try:
                if "T" in iso_val:
                    datetime.datetime.fromisoformat(iso_val.replace("Z", "+00:00"))
                else:
                    datetime.date.fromisoformat(iso_val)
            except ValueError:
                errors.append(f"src/data/ptacSnapshot.js has invalid ISO snapshotDate: {iso_val!r}")

        bl_m = re.search(r"""(?:['"]blacklistByRegNr['"]|\bblacklistByRegNr)\s*[:=]\s*\{""", ptac_src)
        check(bool(bl_m), "src/data/ptacSnapshot.js missing blacklistByRegNr object")
        if bl_m:
            brace_idx = ptac_src.find("{", bl_m.start())
            bl_block = extract_balanced_block(ptac_src, brace_idx)
            check(bl_block is not None, "src/data/ptacSnapshot.js has unterminated blacklistByRegNr block")
            if bl_block is not None:
                reg_keys = extract_top_level_object_keys(bl_block)
                bad_keys = [k for k in reg_keys if not PTAC_REGNR_RE.match(k)]
                check(
                    not bad_keys,
                    f"src/data/ptacSnapshot.js has invalid blacklistByRegNr keys (must match ^[45]\\d{{10}}$): {bad_keys[:5]}",
                )

    # 8. Shop hygiene checks in src/core/constants.js
    ds_m = re.search(r"\bDEFAULT_SETTINGS\s*=\s*\{", constants_src)
    check(bool(ds_m), "Could not locate DEFAULT_SETTINGS in src/core/constants.js")
    if ds_m:
        ds_block = extract_balanced_block(constants_src, constants_src.find("{", ds_m.start()))
        check(ds_block is not None, "Unterminated DEFAULT_SETTINGS block in src/core/constants.js")
        if ds_block is not None:
            ds_clean = strip_js_comments(ds_block).lower()
            check(
                "'anete.lv'" not in ds_clean and '"anete.lv"' not in ds_clean,
                "DEFAULT_SETTINGS in src/core/constants.js must NOT pre-ban anete.lv",
            )

    ts_m = re.search(r"\bTRUSTED_LV_SHOPS\s*=\s*\[", constants_src)
    check(bool(ts_m), "Could not locate TRUSTED_LV_SHOPS in src/core/constants.js")
    if ts_m:
        ts_block = extract_balanced_block(constants_src, constants_src.find("[", ts_m.start()))
        check(ts_block is not None, "Unterminated TRUSTED_LV_SHOPS block in src/core/constants.js")
        if ts_block is not None:
            ts_clean = strip_js_comments(ts_block).lower()
            for dead_shop in DEAD_TRUSTED_SHOPS:
                check(
                    f"'{dead_shop}'" not in ts_clean and f'"{dead_shop}"' not in ts_clean,
                    f"TRUSTED_LV_SHOPS in src/core/constants.js still contains dead shop '{dead_shop}'",
                )

    # 9. Archives, LF determinism & required files inside zip/xpi
    for arc in ("lv-price-pro-chromium.zip", "lv-price-pro-firefox.xpi", "lv-price-pro-source.zip"):
        ap = DIST / arc
        check(ap.exists() and ap.stat().st_size > 1000, f"Missing/tiny archive: {arc}")
        if ap.exists():
            with zipfile.ZipFile(ap) as zf:
                arc_names = set(zf.namelist())
                if arc == "lv-price-pro-source.zip":
                    check("BUILD_AMO.md" in arc_names, "lv-price-pro-source.zip missing BUILD_AMO.md")
                else:
                    check("boot.js" in arc_names, f"{arc} missing boot.js")
                    check("background.js" in arc_names, f"{arc} missing background.js")
                    check("popup/permissions.html" in arc_names, f"{arc} missing popup/permissions.html")
                    check("popup/permissions.js" in arc_names, f"{arc} missing popup/permissions.js")
                for info in zf.infolist():
                    if Path(info.filename).suffix.lower() in TEXT_EXTS:
                        if b"\r" in zf.read(info.filename):
                            errors.append(f"{arc}:{info.filename} contains CRLF")

    # 10. v1.5.0 Intelligence modules size budget (< 40 KB unminified combined; ~34.9 KB unminified / ~13.3 KB gzipped)
    intel_files = [
        ROOT / "src/core/stemmer.js",
        ROOT / "src/core/specExtractor.js",
        ROOT / "src/core/entityResolver.js",
    ]
    present_intel = [p for p in intel_files if p.exists()]
    if present_intel:
        intel_bytes = sum(p.stat().st_size for p in present_intel)
        check(
            intel_bytes < 40 * 1024,
            f"Combined size of {', '.join(p.name for p in present_intel)} exceeds 40 KB ({intel_bytes} bytes)",
        )

    # 11. Virtual Scroller static hygiene checks (when src/ui/virtualScroller.js is present)
    vs_path = ROOT / "src/ui/virtualScroller.js"
    if vs_path.exists():
        vs_raw = vs_path.read_bytes()
        check(b"\r" not in vs_raw, "src/ui/virtualScroller.js contains CRLF")
        vs_code = vs_raw.decode("utf-8")
        check(
            "content-visibility" not in vs_code.lower() and "contentvisibility" not in vs_code.lower(),
            "src/ui/virtualScroller.js must NOT use content-visibility (conflicts with virtual scrolling)",
        )
        for name, pat in DANGEROUS_SINKS:
            for m in re.finditer(pat, vs_code):
                line_no = vs_code[: m.start()].count("\n") + 1
                line_txt = vs_code.splitlines()[line_no - 1].strip()
                errors.append(f"src/ui/virtualScroller.js:{line_no} contains {name}: {line_txt[:100]}")
        for m in re.finditer(r"\(\?<[=!]", vs_code):
            line_no = vs_code[: m.start()].count("\n") + 1
            line_txt = vs_code.splitlines()[line_no - 1].strip()
            errors.append(f"src/ui/virtualScroller.js:{line_no} contains ES2018 lookbehind: {line_txt[:100]}")
        for m in re.finditer(
            r"""addEventListener\s*\(\s*['"](?:unload|beforeunload)['"]|\bon(?:before)?unload\s*=""",
            vs_code,
        ):
            line_no = vs_code[: m.start()].count("\n") + 1
            line_txt = vs_code.splitlines()[line_no - 1].strip()
            errors.append(f"src/ui/virtualScroller.js:{line_no} contains BFCache-breaking unload listener: {line_txt[:100]}")

    # 12. Sparkline SVG static security checks (when src/ui/sparkline.js is present)
    spark_path = ROOT / "src/ui/sparkline.js"
    if spark_path.exists():
        spark_code = spark_path.read_text("utf-8")
        for name, pat in DANGEROUS_SINKS[:3]:
            for m in re.finditer(pat, spark_code):
                line_no = spark_code[: m.start()].count("\n") + 1
                line_txt = spark_code.splitlines()[line_no - 1].strip()
                errors.append(f"src/ui/sparkline.js:{line_no} contains {name}: {line_txt[:100]}")

    if errors:
        return fail(errors)

    print(f"\n=== RELEASE GATE v{version}: ALL CHECKS PASSED (0 errors) ===")
    return 0


def fail(errors: list[str]) -> int:
    print(f"\n=== RELEASE GATE FAILED ({len(errors)} issues) ===", file=sys.stderr)
    for e in errors:
        print(f"  - {e}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
