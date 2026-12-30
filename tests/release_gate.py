#!/usr/bin/env python3
"""
LV Price Pro — Automated Release Gate (Phase 5).
Run before every release tag:
  python tests/release_gate.py

Verifies:
  1. Python syntax check (build.py, sign_amo.py, tests/test_server.py)
  2. Fresh production build via build.py
  3. Manifest compliance (version parity, CWS <=132-char description, no host_permissions,
     Firefox gecko.id == lv-price-pro@local.extension, data_collection_permissions == ["none"])
  4. Popup HTML version injection
  5. Strict static security / AMO / Safari iOS / ESM audit across all dist JS bundles
     (0 innerHTML/outerHTML/insertAdjacentHTML/document.write/eval/Function/createContextualFragment,
      0 ES2018 regex lookbehinds, 0 leftover ESM import/export)
  6. Deterministic LF line endings across all dist text files and zip/xpi archives
  7. Userscript header invariants (@noframes, @grant GM_addValueChangeListener)
"""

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

DANGEROUS_SINKS = [
    ("innerHTML", r"\.innerHTML\b"),
    ("outerHTML", r"\.outerHTML\b"),
    ("insertAdjacentHTML", r"\.insertAdjacentHTML\b"),
    ("document.write", r"\bdocument\.write(?:ln)?\s*\("),
    ("eval", r"\beval\s*\("),
    ("new Function", r"\bnew\s+Function\s*\("),
    ("createContextualFragment", r"\bcreateContextualFragment\s*\("),
]

TEXT_EXTS = {".js", ".json", ".html", ".css", ".md", ".py", ".txt"}


def main() -> int:
    errors: list[str] = []

    def check(cond: bool, msg: str) -> None:
        if not cond:
            errors.append(msg)

    # 1. Python syntax checks
    for pyf in ("build.py", "sign_amo.py", "tests/test_server.py"):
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
    build_ver_m = re.search(r'^VERSION\s*=\s*"([^"]+)"', (ROOT / "build.py").read_text("utf-8"), re.MULTILINE)
    const_ver_m = re.search(r"APP_VERSION\s*=\s*'([^']+)'", (ROOT / "src/core/constants.js").read_text("utf-8"))
    version = build_ver_m.group(1) if build_ver_m else ""
    check(bool(version), "Could not parse VERSION from build.py")
    check(const_ver_m and const_ver_m.group(1) == version, f"APP_VERSION ({const_ver_m.group(1) if const_ver_m else '?'}) != build.py VERSION ({version})")

    # 3. Manifest & popup HTML checks
    for target in ("chromium", "firefox"):
        mpath = DIST / target / "manifest.json"
        check(mpath.exists(), f"Missing {mpath}")
        if mpath.exists():
            m = json.loads(mpath.read_text("utf-8"))
            desc = m.get("description", "")
            check(m.get("version") == version, f"{target} manifest version != {version}: {m.get('version')}")
            check(len(desc) <= 132, f"{target} description > 132 chars ({len(desc)})")
            check("host_permissions" not in m, f"{target} manifest must not request host_permissions")
            if target == "firefox":
                gecko = m.get("browser_specific_settings", {}).get("gecko", {})
                check(gecko.get("id") == EXPECTED_GECKO_ID, f"firefox gecko.id changed: {gecko.get('id')}")
                check(
                    gecko.get("data_collection_permissions", {}).get("required") == ["none"],
                    f"firefox missing data_collection_permissions none: {gecko}",
                )

        phtml = DIST / target / "popup" / "popup.html"
        check(phtml.exists(), f"Missing {phtml}")
        if phtml.exists():
            txt = phtml.read_text("utf-8")
            check("{{VERSION}}" not in txt, f"{target} popup.html has unreplaced {{{{VERSION}}}}")
            check(f"v{version}" in txt, f"{target} popup.html missing v{version}")

    # 4. Static JS security, Safari iOS lookbehind, ESM, and LF checks
    js_files = [
        DIST / "chromium" / "content.js",
        DIST / "chromium" / "popup" / "popup.js",
        DIST / "firefox" / "content.js",
        DIST / "firefox" / "popup" / "popup.js",
        DIST / "userscript" / "lv-price-pro.user.js",
    ]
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

    # 5. Userscript metadata invariants
    us = (DIST / "userscript" / "lv-price-pro.user.js").read_text("utf-8")
    check("// @noframes" in us, "Userscript missing @noframes")
    check("GM_addValueChangeListener" in us, "Userscript missing @grant GM_addValueChangeListener")
    check(f"// @version      {version}" in us, f"Userscript missing @version {version}")

    # 6. Archives & LF determinism inside zip/xpi
    for arc in ("lv-price-pro-chromium.zip", "lv-price-pro-firefox.xpi", "lv-price-pro-source.zip"):
        ap = DIST / arc
        check(ap.exists() and ap.stat().st_size > 1000, f"Missing/tiny archive: {arc}")
        if ap.exists():
            with zipfile.ZipFile(ap) as zf:
                for info in zf.infolist():
                    if Path(info.filename).suffix.lower() in TEXT_EXTS:
                        if b"\r" in zf.read(info.filename):
                            errors.append(f"{arc}:{info.filename} contains CRLF")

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
