#!/usr/bin/env python3
"""
Hardened zero-dependency multi-target builder for LV Price Pro.
Produces:
  1. dist/chromium/            (+ dist/lv-price-pro-chromium.zip)  Chrome, Edge, Brave, Android Kiwi/Edge
  2. dist/firefox/             (+ dist/lv-price-pro-firefox.xpi)   Firefox Desktop & Firefox Android
  3. dist/userscript/lv-price-pro.user.js                          Safari iOS (Userscripts) / Tampermonkey / Violentmonkey
  4. dist/lv-price-pro-source.zip                                  Clean AMO source submission archive
"""

import json
import re
import shutil
import struct
import zipfile
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "src"
DIST = ROOT / "dist"
VERSION = "1.2.0"

# Chrome Web Store enforces a strict 132-char limit on manifest.json "description"
EXTENSION_DESCRIPTION = (
    "Современный UI, ЧС спам-магазинов, Google-операторы поиска, hover-zoom и "
    "гистограмма цен для salidzini.lv и kurpirkt.lv."
)
assert len(EXTENSION_DESCRIPTION) <= 132, f"Description too long ({len(EXTENSION_DESCRIPTION)} > 132)"

USERSCRIPT_HEADER = f"""// ==UserScript==
// @name         LV Price Pro — Salidzini & KurPirkt Redesign
// @namespace    https://github.com/ainodalok/lv-price-pro
// @version      {VERSION}
// @description  Modern UI, shop blacklist, Google-style search operators, punctuation-aware search, multi-page loader, price histogram & hover-zoom for salidzini.lv and kurpirkt.lv.
// @author       ainodalok
// @match        https://www.salidzini.lv/*
// @match        https://salidzini.lv/*
// @match        https://www.kurpirkt.lv/*
// @match        https://kurpirkt.lv/*
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-end
// @noframes
// ==/UserScript==
"""


def make_png_icon(size: int) -> bytes:
    """Generate a crisp rounded-square blue PNG icon with a stylized filter emblem."""
    rows = []
    cx = (size - 1) / 2.0
    cy = (size - 1) / 2.0
    radius = size * 0.22

    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            dx = max(abs(x - cx) - (size / 2.0 - radius), 0.0)
            dy = max(abs(y - cy) - (size / 2.0 - radius), 0.0)
            dist = (dx * dx + dy * dy) ** 0.5 - radius

            if dist > 0.8:
                row.extend((0, 0, 0, 0))
                continue

            alpha = 255 if dist <= -0.5 else int(max(0.0, min(1.0, (0.8 - dist) / 1.3)) * 255)
            t = (x + y) / (2.0 * max(1, size - 1))
            r = int(37 * (1 - t) + 14 * t)
            g = int(99 * (1 - t) + 165 * t)
            b = int(235 * (1 - t) + 233 * t)

            nx = x / size
            ny = y / size
            is_white = (
                (0.20 <= ny <= 0.31 and 0.18 <= nx <= 0.82)
                or (0.44 <= ny <= 0.55 and 0.29 <= nx <= 0.71)
                or (0.68 <= ny <= 0.79 and 0.41 <= nx <= 0.59)
            )
            if is_white:
                r, g, b = 255, 255, 255

            dot_d = ((nx - 0.76) ** 2 + (ny - 0.74) ** 2) ** 0.5
            if dot_d <= 0.12:
                r, g, b = 34, 197, 94

            row.extend((r, g, b, alpha))
        rows.append(bytes(row))

    raw = b"".join(rows)

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )


IMPORT_RE = re.compile(
    r"""^[ \t]*import[ \t]+\{([^}]+)\}[ \t]+from[ \t]+(['"])([^'"]+)\2[ \t]*;?(?:[ \t]*//[^\n]*)?$""",
    re.MULTILINE | re.DOTALL,
)
EXPORT_BLOCK_RE = re.compile(
    r"""^[ \t]*export[ \t]+\{([^}]+)\}[ \t]*;?(?:[ \t]*//[^\n]*)?$""",
    re.MULTILINE,
)
EXPORT_DECL_RE = re.compile(
    r"""^([ \t]*)export[ \t]+(async[ \t]+function|function|class|const|let|var)[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)""",
    re.MULTILINE,
)
LEFTOVER_ESM_RE = re.compile(r"""^[ \t]*(?:import|export)[ \t]+\S""", re.MULTILINE)


def strip_js_comments_in_specifiers(spec: str) -> str:
    spec = re.sub(r"//[^\n]*", "", spec)
    spec = re.sub(r"/\*.*?\*/", "", spec, flags=re.DOTALL)
    return spec


def transform_module(rel_id: str, code: str, file_path: Path, base_dir: Path = SRC) -> tuple[str, list[str]]:
    deps = []

    def replace_import(match: re.Match) -> str:
        specifiers = strip_js_comments_in_specifiers(match.group(1))
        source = match.group(3)
        dep_id = (file_path.parent / source).resolve().relative_to(base_dir).as_posix()
        deps.append(dep_id)
        bindings = []
        for part in specifiers.split(","):
            part = part.strip()
            if not part:
                continue
            if " as " in part:
                orig, alias = [p.strip() for p in part.split(" as ", 1)]
                bindings.append(f"{orig}: {alias}")
            else:
                bindings.append(part)
        return f"const {{ {', '.join(bindings)} }} = __require({json.dumps(dep_id)});"

    transformed = IMPORT_RE.sub(replace_import, code)
    exported_names: list[tuple[str, str]] = []

    def replace_export_decl(match: re.Match) -> str:
        indent, kind, name = match.group(1), match.group(2), match.group(3)
        exported_names.append((name, name))
        return f"{indent}{kind} {name}"

    transformed = EXPORT_DECL_RE.sub(replace_export_decl, transformed)

    def replace_export_block(match: re.Match) -> str:
        cleaned = strip_js_comments_in_specifiers(match.group(1))
        for part in cleaned.split(","):
            part = part.strip()
            if not part:
                continue
            if " as " in part:
                local, exp = [p.strip() for p in part.split(" as ", 1)]
                exported_names.append((exp, local))
            else:
                exported_names.append((part, part))
        return ""

    transformed = EXPORT_BLOCK_RE.sub(replace_export_block, transformed)

    leftover = LEFTOVER_ESM_RE.findall(transformed)
    if leftover:
        raise RuntimeError(f"Unconverted ES module syntax in {rel_id}: {leftover[:3]}")

    export_lines = "\n".join(f"  __exports[{json.dumps(exp)}] = {local};" for exp, local in exported_names)
    wrapped = (
        f"__modules[{json.dumps(rel_id)}] = function(__exports, __require) {{\n"
        f"{transformed}\n"
        f"{export_lines}\n"
        f"}};\n"
    )
    return wrapped, deps


def bundle_entry(entry_rel: str, base_dir: Path = SRC, virtual_modules: dict[str, str] | None = None, export_global: str | None = None) -> str:
    virtuals = virtual_modules or {}
    compiled: dict[str, str] = {}
    order: list[str] = []

    def visit(rel_id: str):
        if rel_id in compiled:
            return
        file_path = base_dir / rel_id
        code = virtuals[rel_id] if rel_id in virtuals else file_path.read_text(encoding="utf-8")
        wrapped, deps = transform_module(rel_id, code, file_path, base_dir)
        compiled[rel_id] = wrapped
        for dep in deps:
            visit(dep)
        order.append(rel_id)

    visit(entry_rel)

    parts = [
        "(function() {",
        "'use strict';",
        "const __modules = Object.create(null);",
        "const __cache = Object.create(null);",
        "function __require(id) {",
        "  if (__cache[id]) return __cache[id].exports;",
        "  if (!__modules[id]) throw new Error('[LV Price Pro] Missing module: ' + id);",
        "  const mod = { exports: {} };",
        "  __cache[id] = mod;",
        "  __modules[id](mod.exports, __require);",
        "  return mod.exports;",
        "}",
        "",
    ]
    for rel_id in order:
        parts.append(compiled[rel_id])
    if export_global:
        parts.append(f"window[{json.dumps(export_global)}] = __require({json.dumps(entry_rel)});")
    else:
        parts.append(f"__require({json.dumps(entry_rel)});")
    parts.append("})();")
    return "\n".join(parts) + "\n"


def bundle_app() -> str:
    styles_css = (SRC / "ui" / "styles.css").read_text(encoding="utf-8")
    return bundle_entry(
        "main.js",
        base_dir=SRC,
        virtual_modules={"ui/styles.inline.js": f"export const STYLES_CSS = {json.dumps(styles_css)};\n"},
    )


def bundle_popup() -> str:
    return bundle_entry("popup/popup.js", base_dir=SRC)


def base_manifest(is_firefox: bool) -> dict:
    # No host_permissions needed: content scripts make same-origin fetches under content_scripts.matches,
    # and popup toggles open tabs live via storage.onChanged!
    manifest = {
        "manifest_version": 3,
        "name": "LV Price Pro — Salidzini & KurPirkt Redesign",
        "short_name": "LV Price Pro",
        "version": VERSION,
        "description": EXTENSION_DESCRIPTION,
        "permissions": ["storage"],
        "icons": {
            "16": "icons/icon16.png",
            "48": "icons/icon48.png",
            "128": "icons/icon128.png",
        },
        "action": {
            "default_title": "LV Price Pro",
            "default_popup": "popup/popup.html",
            "default_icon": {
                "16": "icons/icon16.png",
                "48": "icons/icon48.png",
                "128": "icons/icon128.png",
            },
        },
        "content_scripts": [
            {
                "matches": [
                    "https://www.salidzini.lv/*",
                    "https://salidzini.lv/*",
                    "https://www.kurpirkt.lv/*",
                    "https://kurpirkt.lv/*",
                ],
                "js": ["content.js"],
                "run_at": "document_end",
            }
        ],
    }

    if is_firefox:
        manifest["browser_specific_settings"] = {
            "gecko": {
                "id": "lv-price-pro@local.extension",
                "strict_min_version": "140.0",
                "data_collection_permissions": {
                    "required": ["none"],
                },
            },
            "gecko_android": {
                "strict_min_version": "142.0",
            },
        }
    return manifest


def write_extension_target(target_dir: Path, bundle_js: str, popup_js: str, popup_html: str, is_firefox: bool, archive_path: Path):
    if target_dir.exists():
        shutil.rmtree(target_dir)
    (target_dir / "icons").mkdir(parents=True, exist_ok=True)
    (target_dir / "popup").mkdir(parents=True, exist_ok=True)

    for sz in (16, 48, 128):
        (target_dir / "icons" / f"icon{sz}.png").write_bytes(make_png_icon(sz))

    (target_dir / "popup" / "popup.html").write_text(popup_html, encoding="utf-8")
    (target_dir / "popup" / "popup.js").write_text(popup_js, encoding="utf-8")
    (target_dir / "content.js").write_text(bundle_js, encoding="utf-8")
    (target_dir / "manifest.json").write_text(
        json.dumps(base_manifest(is_firefox), indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    if archive_path.exists():
        archive_path.unlink()
    with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for f in sorted(target_dir.rglob("*")):
            if f.is_file():
                zf.write(f, f.relative_to(target_dir).as_posix())


def build():
    DIST.mkdir(parents=True, exist_ok=True)
    bundle_js = bundle_app()
    popup_js = bundle_popup()
    popup_html = (SRC / "popup" / "popup.html").read_text(encoding="utf-8").replace("{{VERSION}}", VERSION)

    write_extension_target(
        DIST / "chromium",
        bundle_js,
        popup_js,
        popup_html,
        is_firefox=False,
        archive_path=DIST / "lv-price-pro-chromium.zip",
    )

    write_extension_target(
        DIST / "firefox",
        bundle_js,
        popup_js,
        popup_html,
        is_firefox=True,
        archive_path=DIST / "lv-price-pro-firefox.xpi",
    )

    us_dir = DIST / "userscript"
    us_dir.mkdir(parents=True, exist_ok=True)
    (us_dir / "lv-price-pro.user.js").write_text(
        USERSCRIPT_HEADER + "\n" + bundle_js, encoding="utf-8"
    )

    src_zip = DIST / "lv-price-pro-source.zip"
    if src_zip.exists():
        src_zip.unlink()
    with zipfile.ZipFile(src_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for top_file in ("build.py", "README.md", "LICENSE"):
            fp = ROOT / top_file
            if fp.is_file():
                zf.write(fp, top_file)
        for f in sorted(SRC.rglob("*")):
            if f.is_file() and "__pycache__" not in f.parts:
                zf.write(f, f.relative_to(ROOT).as_posix())

    size_kb = len(bundle_js.encode("utf-8")) / 1024.0
    print(f"Built LV Price Pro v{VERSION} successfully ({size_kb:.1f} KB content bundle):")
    print(f"  - Chromium  : {DIST / 'chromium'} (+ lv-price-pro-chromium.zip)")
    print(f"  - Firefox   : {DIST / 'firefox'} (+ lv-price-pro-firefox.xpi)")
    print(f"  - Userscript: {us_dir / 'lv-price-pro.user.js'}")
    print(f"  - AMO Source: {src_zip}")


if __name__ == "__main__":
    build()
