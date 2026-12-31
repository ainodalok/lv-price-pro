#!/usr/bin/env python3
"""
Hardened zero-dependency multi-target builder for LV Price Pro.
Produces:
  1. dist/chromium/            (+ dist/lv-price-pro-chromium.zip)  Chrome, Edge, Brave, Android Kiwi/Edge
  2. dist/firefox/             (+ dist/lv-price-pro-firefox.xpi)   Firefox Desktop & Firefox Android
  3. dist/userscript/lv-price-pro.user.js (+ .meta.js)             Safari iOS (Userscripts) / Tampermonkey / Violentmonkey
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
VERSION = "2.0.1"

# Mozilla AMO enforces a strict 45-char limit on manifest.json "name"
EXTENSION_NAME = "LV Price Pro — Salidzini & KurPirkt"
assert len(EXTENSION_NAME) <= 45, f"Name too long ({len(EXTENSION_NAME)} > 45)"
# Chrome Web Store enforces a strict 132-char limit on manifest.json "description"
EXTENSION_DESCRIPTION = (
    "Удобный UI, фасеты, история цен, ISOP-корзина, поиск S+K, "
    "операторы, честная цена с доставкой и PTAC для Salidzini/KurPirkt."
)
assert len(EXTENSION_DESCRIPTION) <= 132, f"Description too long ({len(EXTENSION_DESCRIPTION)} > 132)"

MATCH_URLS = [
    "https://www.salidzini.lv/*",
    "https://salidzini.lv/*",
    "https://www.kurpirkt.lv/*",
    "https://kurpirkt.lv/*",
]

FIREFOX_UPDATE_URL = "https://raw.githubusercontent.com/ainodalok/lv-price-pro/main/updates.json"
USERSCRIPT_META_URL = "https://github.com/ainodalok/lv-price-pro/releases/latest/download/lv-price-pro.meta.js"
USERSCRIPT_DOWNLOAD_URL = "https://github.com/ainodalok/lv-price-pro/releases/latest/download/lv-price-pro.user.js"

USERSCRIPT_HEADER = f"""// ==UserScript==
// @name         {EXTENSION_NAME}
// @namespace    https://github.com/ainodalok/lv-price-pro
// @version      {VERSION}
// @description  Smart filter, spec facets, SKU grouping, custom shop hiding, Google-style search operators, honest price with delivery, PTAC checks, price histogram & hover-zoom for salidzini.lv and kurpirkt.lv.
// @author       ainodalok
// @updateURL    {USERSCRIPT_META_URL}
// @downloadURL  {USERSCRIPT_DOWNLOAD_URL}
// @match        https://www.salidzini.lv/*
// @match        https://salidzini.lv/*
// @match        https://www.kurpirkt.lv/*
// @match        https://kurpirkt.lv/*
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @run-at       document-start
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


MASK_TOKEN_RE = re.compile(r"\x00LVPP_MASK_(\d+)\x00")

IMPORT_RE = re.compile(
    r"""^[ \t]*import[ \t]+\{([^}]+)\}[ \t]+from[ \t]+(['"])([^'"]+)\2[ \t]*;?(?:[ \t]*(?://[^\n]*|\x00LVPP_MASK_\d+\x00))*$""",
    re.MULTILINE | re.DOTALL,
)
EXPORT_BLOCK_RE = re.compile(
    r"""^[ \t]*export[ \t]+\{([^}]+)\}[ \t]*;?(?:[ \t]*(?://[^\n]*|\x00LVPP_MASK_\d+\x00))*$""",
    re.MULTILINE,
)
EXPORT_FN_CLASS_RE = re.compile(
    r"""^([ \t]*)export[ \t]+(async[ \t]+function\*?|function\*?|class)[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)""",
    re.MULTILINE,
)
EXPORT_VAR_RE = re.compile(
    r"""^([ \t]*)export[ \t]+(const|let|var)[ \t]+""",
    re.MULTILINE,
)
LEFTOVER_ESM_RE = re.compile(r"""^[ \t]*(?:import|export)[ \t]+\S""", re.MULTILINE)

REGEX_BEFORE_TOKENS = {
    None,
    "(",
    "[",
    "{",
    ",",
    ";",
    ":",
    "?",
    "=",
    "!",
    "&",
    "|",
    "^",
    "~",
    "+",
    "-",
    "*",
    "%",
    "<",
    ">",
    "=>",
    "return",
    "case",
    "throw",
    "in",
    "of",
    "typeof",
    "void",
    "delete",
    "yield",
    "await",
    "new",
    "else",
    "do",
}

CONTINUATION_PREV_TOKENS = {
    "=",
    ",",
    "+",
    "-",
    "*",
    "/",
    "%",
    "&",
    "|",
    "^",
    "&&",
    "||",
    "??",
    "?",
    ":",
    "=>",
    ".",
    "?.",
}

BINARY_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".woff", ".woff2", ".zip", ".xpi"}


def _is_ident_start(ch: str) -> bool:
    return ch.isalpha() or ch in ("_", "$")


def _is_ident_part(ch: str) -> bool:
    return ch.isalnum() or ch in ("_", "$")


def _scan_quoted_string(code: str, start: int) -> int:
    quote = code[start]
    i = start + 1
    n = len(code)
    while i < n:
        ch = code[i]
        if ch == "\\":
            i += 2
            continue
        if ch == quote:
            return i + 1
        i += 1
    return n


def _try_scan_regex_literal(code: str, start: int) -> int | None:
    """Scan a JS regex literal starting at `start` ('/'). Returns end index or None if invalid."""
    n = len(code)
    i = start + 1
    in_class = False
    while i < n:
        ch = code[i]
        if ch in ("\n", "\r"):
            return None
        if ch == "\\":
            if i + 1 >= n or code[i + 1] in ("\n", "\r"):
                return None
            i += 2
            continue
        if ch == "[":
            in_class = True
            i += 1
            continue
        if ch == "]":
            in_class = False
            i += 1
            continue
        if ch == "/" and not in_class:
            i += 1
            while i < n and code[i].isalpha():
                i += 1
            return i
        i += 1
    return None


def _scan_template_literal(code: str, start: int) -> int:
    """Scan an entire JS template literal (including nested ${...} expressions) starting at '`'."""
    n = len(code)
    i = start + 1
    while i < n:
        ch = code[i]
        if ch == "\\":
            i += 2
            continue
        if ch == "`":
            return i + 1
        if ch == "$" and i + 1 < n and code[i + 1] == "{":
            i += 2
            brace_depth = 1
            prev_sig: str | None = "{"
            while i < n and brace_depth > 0:
                c = code[i]
                if c in " \t\r\n":
                    i += 1
                    continue
                if c == "/" and i + 1 < n and code[i + 1] == "/":
                    nl = code.find("\n", i + 2)
                    i = n if nl == -1 else nl + 1
                    continue
                if c == "/" and i + 1 < n and code[i + 1] == "*":
                    end_c = code.find("*/", i + 2)
                    i = n if end_c == -1 else end_c + 2
                    continue
                if c in ("'", '"'):
                    i = _scan_quoted_string(code, i)
                    prev_sig = "STR"
                    continue
                if c == "`":
                    i = _scan_template_literal(code, i)
                    prev_sig = "TPL"
                    continue
                if c == "/" and prev_sig in REGEX_BEFORE_TOKENS:
                    re_end = _try_scan_regex_literal(code, i)
                    if re_end is not None:
                        i = re_end
                        prev_sig = "REGEX"
                        continue
                if c == "{":
                    brace_depth += 1
                    prev_sig = "{"
                    i += 1
                    continue
                if c == "}":
                    brace_depth -= 1
                    prev_sig = "}"
                    i += 1
                    continue
                if _is_ident_start(c):
                    j = i + 1
                    while j < n and _is_ident_part(code[j]):
                        j += 1
                    prev_sig = code[i:j]
                    i = j
                    continue
                if c.isdigit():
                    j = i + 1
                    while j < n and (code[j].isalnum() or code[j] in (".", "_")):
                        j += 1
                    prev_sig = "NUM"
                    i = j
                    continue
                two = code[i : i + 2]
                if two in ("=>", "++", "--"):
                    prev_sig = two
                    i += 2
                    continue
                prev_sig = c
                i += 1
            continue
        i += 1
    return n


def mask_js_non_code(code: str) -> tuple[str, list[str]]:
    """Temporarily mask /* ... */ block comments, template literals, and multiline strings."""
    masks: list[str] = []
    out: list[str] = []
    n = len(code)
    i = 0
    prev_sig: str | None = None

    def emit_mask(segment: str) -> str:
        idx = len(masks)
        masks.append(segment)
        return f"\x00LVPP_MASK_{idx}\x00"

    while i < n:
        ch = code[i]
        if ch in " \t\r\n":
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and code[i + 1] == "/":
            nl = code.find("\n", i + 2)
            end = n if nl == -1 else nl
            out.append(code[i:end])
            i = end
            continue
        if ch == "/" and i + 1 < n and code[i + 1] == "*":
            end_c = code.find("*/", i + 2)
            end = n if end_c == -1 else end_c + 2
            out.append(emit_mask(code[i:end]))
            i = end
            continue
        if ch == "`":
            end = _scan_template_literal(code, i)
            out.append(emit_mask(code[i:end]))
            prev_sig = "TPL"
            i = end
            continue
        if ch in ("'", '"'):
            end = _scan_quoted_string(code, i)
            seg = code[i:end]
            if "\n" in seg or "\r" in seg:
                out.append(emit_mask(seg))
            else:
                out.append(seg)
            prev_sig = "STR"
            i = end
            continue
        if ch == "/" and prev_sig in REGEX_BEFORE_TOKENS:
            re_end = _try_scan_regex_literal(code, i)
            if re_end is not None:
                out.append(code[i:re_end])
                prev_sig = "REGEX"
                i = re_end
                continue
        if _is_ident_start(ch):
            j = i + 1
            while j < n and _is_ident_part(code[j]):
                j += 1
            tok = code[i:j]
            out.append(tok)
            prev_sig = tok
            i = j
            continue
        if ch.isdigit():
            j = i + 1
            while j < n and (code[j].isalnum() or code[j] in (".", "_")):
                j += 1
            out.append(code[i:j])
            prev_sig = "NUM"
            i = j
            continue
        two = code[i : i + 2]
        if two in ("=>", "++", "--"):
            out.append(two)
            prev_sig = two
            i += 2
            continue
        out.append(ch)
        prev_sig = ch
        i += 1

    return "".join(out), masks


def unmask_js(text: str, masks: list[str]) -> str:
    if not masks:
        return text
    return MASK_TOKEN_RE.sub(lambda m: masks[int(m.group(1))], text)


def _skip_ws_and_masks(code: str, i: int) -> int:
    n = len(code)
    while i < n:
        if code[i] in " \t\r\n":
            i += 1
            continue
        if code[i] == "\x00":
            m = MASK_TOKEN_RE.match(code, i)
            if m:
                i = m.end()
                continue
        if code[i] == "/" and i + 1 < n and code[i + 1] == "/":
            nl = code.find("\n", i + 2)
            i = n if nl == -1 else nl + 1
            continue
        break
    return i


def _extract_destructure_names(code: str, start: int) -> tuple[list[str], int]:
    """Extract bound variable names from a `{ a, b: c }` or `[a, b]` destructuring pattern."""
    n = len(code)
    opener = code[start]
    closer = "}" if opener == "{" else "]"
    i = start + 1
    names: list[str] = []
    depth_paren = 0
    depth_bracket = 0
    depth_brace = 0
    in_default = False
    pending_ident: str | None = None

    while i < n:
        ch = code[i]
        if ch in " \t\r\n":
            i += 1
            continue
        if ch == "\x00":
            m = MASK_TOKEN_RE.match(code, i)
            if m:
                i = m.end()
                continue
        if ch == "/" and i + 1 < n and code[i + 1] == "/":
            nl = code.find("\n", i + 2)
            i = n if nl == -1 else nl + 1
            continue
        if ch in ("'", '"'):
            i = _scan_quoted_string(code, i)
            continue

        at_top = depth_paren == 0 and depth_bracket == 0 and depth_brace == 0
        if at_top and ch == closer:
            if not in_default and pending_ident:
                names.append(pending_ident)
            return names, i + 1

        if at_top and ch == ",":
            if not in_default and pending_ident:
                names.append(pending_ident)
            pending_ident = None
            in_default = False
            i += 1
            continue

        if at_top and not in_default:
            if ch == ":" and opener == "{":
                pending_ident = None
                i += 1
                continue
            if ch == "=":
                if pending_ident:
                    names.append(pending_ident)
                    pending_ident = None
                in_default = True
                i += 1
                continue
            if ch in ("{", "["):
                sub_names, next_i = _extract_destructure_names(code, i)
                names.extend(sub_names)
                pending_ident = None
                i = next_i
                continue
            if ch == "." and code[i : i + 3] == "...":
                i += 3
                continue
            if _is_ident_start(ch):
                j = i + 1
                while j < n and _is_ident_part(code[j]):
                    j += 1
                pending_ident = code[i:j]
                i = j
                continue

        if ch == "(":
            depth_paren += 1
        elif ch == ")":
            depth_paren = max(0, depth_paren - 1)
        elif ch == "[":
            depth_bracket += 1
        elif ch == "]":
            depth_bracket = max(0, depth_bracket - 1)
        elif ch == "{":
            depth_brace += 1
        elif ch == "}":
            depth_brace = max(0, depth_brace - 1)
        i += 1

    return names, i


def extract_var_declarator_names(masked_code: str, start: int) -> list[str]:
    """Extract all declarator names from `export const/let/var a = 1, b = 2;` (including multiline)."""
    n = len(masked_code)
    i = start
    names: list[str] = []
    paren = 0
    bracket = 0
    brace = 0
    expecting_binding = True
    prev_sig: str | None = None

    while i < n:
        ch = masked_code[i]
        if ch in " \t\r":
            i += 1
            continue
        if ch == "\x00":
            m = MASK_TOKEN_RE.match(masked_code, i)
            if m:
                i = m.end()
                continue
        if ch == "/" and i + 1 < n and masked_code[i + 1] == "/":
            nl = masked_code.find("\n", i + 2)
            i = n if nl == -1 else nl
            continue

        if ch == "\n":
            if paren == 0 and bracket == 0 and brace == 0 and not expecting_binding:
                nxt_i = _skip_ws_and_masks(masked_code, i + 1)
                if nxt_i >= n:
                    break
                nxt_ch = masked_code[nxt_i]
                nxt_two = masked_code[nxt_i : nxt_i + 2]
                continues = (
                    prev_sig in CONTINUATION_PREV_TOKENS
                    or nxt_ch in (",", ".", "?", ":", "+", "-", "*", "/", "%", "&", "|", "^", "=")
                    or nxt_two in ("&&", "||", "??", "?.")
                )
                if not continues:
                    break
            i += 1
            continue

        if expecting_binding and paren == 0 and bracket == 0 and brace == 0:
            if _is_ident_start(ch):
                j = i + 1
                while j < n and _is_ident_part(masked_code[j]):
                    j += 1
                names.append(masked_code[i:j])
                prev_sig = masked_code[i:j]
                expecting_binding = False
                i = j
                continue
            if ch in ("{", "["):
                sub_names, next_i = _extract_destructure_names(masked_code, i)
                names.extend(sub_names)
                prev_sig = "}" if ch == "{" else "]"
                expecting_binding = False
                i = next_i
                continue

        if ch in ("'", '"'):
            i = _scan_quoted_string(masked_code, i)
            prev_sig = "STR"
            continue
        if ch == "/" and prev_sig in REGEX_BEFORE_TOKENS:
            re_end = _try_scan_regex_literal(masked_code, i)
            if re_end is not None:
                i = re_end
                prev_sig = "REGEX"
                continue

        if paren == 0 and bracket == 0 and brace == 0:
            if ch == ";":
                break
            if ch == ",":
                expecting_binding = True
                prev_sig = ","
                i += 1
                continue

        if ch == "(":
            paren += 1
        elif ch == ")":
            paren = max(0, paren - 1)
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif ch == "{":
            brace += 1
        elif ch == "}":
            brace = max(0, brace - 1)

        if _is_ident_start(ch):
            j = i + 1
            while j < n and _is_ident_part(masked_code[j]):
                j += 1
            prev_sig = masked_code[i:j]
            i = j
            continue
        if ch.isdigit():
            j = i + 1
            while j < n and (masked_code[j].isalnum() or masked_code[j] in (".", "_")):
                j += 1
            prev_sig = "NUM"
            i = j
            continue
        two = masked_code[i : i + 2]
        if two in ("=>", "&&", "||", "??", "?.", "++", "--"):
            prev_sig = two
            i += 2
            continue

        prev_sig = ch
        i += 1

    return names


def strip_js_comments_in_specifiers(spec: str) -> str:
    spec = re.sub(r"//[^\n]*", "", spec)
    spec = re.sub(r"/\*.*?\*/", "", spec, flags=re.DOTALL)
    return spec


def transform_module(rel_id: str, code: str, file_path: Path, base_dir: Path = SRC) -> tuple[str, list[str]]:
    deps = []
    masked, masks = mask_js_non_code(code)

    def replace_import(match: re.Match) -> str:
        specifiers = strip_js_comments_in_specifiers(unmask_js(match.group(1), masks))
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

    transformed = IMPORT_RE.sub(replace_import, masked)
    exported_names: list[tuple[str, str]] = []

    def replace_export_fn_class(match: re.Match) -> str:
        indent, kind, name = match.group(1), match.group(2), match.group(3)
        exported_names.append((name, name))
        return f"{indent}{kind} {name}"

    transformed = EXPORT_FN_CLASS_RE.sub(replace_export_fn_class, transformed)

    # Handle single & multi-declarator `export const/let/var` statements
    var_matches = list(EXPORT_VAR_RE.finditer(transformed))
    if var_matches:
        pieces: list[str] = []
        last_pos = 0
        for m in var_matches:
            for name in extract_var_declarator_names(transformed, m.end()):
                exported_names.append((name, name))
            pieces.append(transformed[last_pos : m.start()])
            pieces.append(f"{m.group(1)}{m.group(2)} ")
            last_pos = m.end()
        pieces.append(transformed[last_pos:])
        transformed = "".join(pieces)

    def replace_export_block(match: re.Match) -> str:
        cleaned = strip_js_comments_in_specifiers(unmask_js(match.group(1), masks))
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

    transformed = unmask_js(transformed, masks)

    export_lines = "\n".join(f"  __exports[{json.dumps(exp)}] = {local};" for exp, local in exported_names)
    wrapped = (
        f"__modules[{json.dumps(rel_id)}] = function(__exports, __require) {{\n"
        f"{transformed}\n"
        f"{export_lines}\n"
        f"}};\n"
    )
    return wrapped, deps


def write_zip_file(zf: zipfile.ZipFile, src_path: Path, arcname: str):
    """Write a file into a zip archive with deterministic LF line endings for all text files."""
    raw = src_path.read_bytes()
    if src_path.suffix.lower() not in BINARY_EXTS:
        raw = raw.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
    zi = zipfile.ZipInfo(filename=arcname, date_time=(2026, 1, 1, 0, 0, 0))
    zi.compress_type = zipfile.ZIP_DEFLATED
    zi.external_attr = 0o644 << 16
    zf.writestr(zi, raw)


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


def bundle_boot() -> str:
    return bundle_entry("boot.js", base_dir=SRC)


def bundle_app() -> str:
    styles_css = (SRC / "ui" / "styles.css").read_text(encoding="utf-8")
    return bundle_entry(
        "main.js",
        base_dir=SRC,
        virtual_modules={"ui/styles.inline.js": f"export const STYLES_CSS = {json.dumps(styles_css)};\n"},
    )


def bundle_popup() -> str:
    return bundle_entry("popup/popup.js", base_dir=SRC)


def bundle_background() -> str:
    return bundle_entry("background/background.js", base_dir=SRC)


def bundle_permissions() -> str:
    return bundle_entry("popup/permissions.js", base_dir=SRC)


def base_manifest(is_firefox: bool) -> dict:
    # ZERO static host_permissions: content scripts make same-origin fetches under content_scripts.matches,
    # and opt-in dual-site meta-search requests optional_host_permissions only on explicit user action!
    manifest = {
        "manifest_version": 3,
        "name": EXTENSION_NAME,
        "short_name": "LV Price Pro",
        "version": VERSION,
        "description": EXTENSION_DESCRIPTION,
        "permissions": ["storage"],
        "optional_host_permissions": list(MATCH_URLS),
        "background": (
            {"scripts": ["background.js"]}
            if is_firefox
            else {"service_worker": "background.js"}
        ),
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
                "matches": list(MATCH_URLS),
                "js": ["boot.js"],
                "run_at": "document_start",
            },
            {
                "matches": list(MATCH_URLS),
                "js": ["content.js"],
                "run_at": "document_end",
            },
        ],
    }

    if is_firefox:
        manifest["browser_specific_settings"] = {
            "gecko": {
                "id": "lv-price-pro@local.extension",
                "strict_min_version": "140.0",
                "update_url": FIREFOX_UPDATE_URL,
                "data_collection_permissions": {
                    "required": ["none"],
                },
            },
            "gecko_android": {
                "strict_min_version": "142.0",
            },
        }
    return manifest


def write_extension_target(
    target_dir: Path,
    boot_js: str,
    bundle_js: str,
    background_js: str,
    popup_js: str,
    popup_html: str,
    permissions_js: str,
    permissions_html: str,
    is_firefox: bool,
    archive_path: Path,
):
    if target_dir.exists():
        shutil.rmtree(target_dir)
    (target_dir / "icons").mkdir(parents=True, exist_ok=True)
    (target_dir / "popup").mkdir(parents=True, exist_ok=True)

    for sz in (16, 48, 128):
        (target_dir / "icons" / f"icon{sz}.png").write_bytes(make_png_icon(sz))

    (target_dir / "popup" / "popup.html").write_text(popup_html, encoding="utf-8", newline="\n")
    (target_dir / "popup" / "popup.js").write_text(popup_js, encoding="utf-8", newline="\n")
    (target_dir / "popup" / "permissions.html").write_text(permissions_html, encoding="utf-8", newline="\n")
    (target_dir / "popup" / "permissions.js").write_text(permissions_js, encoding="utf-8", newline="\n")
    (target_dir / "background.js").write_text(background_js, encoding="utf-8", newline="\n")
    (target_dir / "boot.js").write_text(boot_js, encoding="utf-8", newline="\n")
    (target_dir / "content.js").write_text(bundle_js, encoding="utf-8", newline="\n")
    (target_dir / "manifest.json").write_text(
        json.dumps(base_manifest(is_firefox), indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
        newline="\n",
    )

    if archive_path.exists():
        archive_path.unlink()
    with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for f in sorted(target_dir.rglob("*")):
            if f.is_file():
                write_zip_file(zf, f, f.relative_to(target_dir).as_posix())


def build():
    DIST.mkdir(parents=True, exist_ok=True)
    boot_js = bundle_boot()
    bundle_js = bundle_app()
    background_js = bundle_background()
    popup_js = bundle_popup()
    permissions_js = bundle_permissions()
    popup_html = (SRC / "popup" / "popup.html").read_text(encoding="utf-8").replace("{{VERSION}}", VERSION)
    permissions_html = (SRC / "popup" / "permissions.html").read_text(encoding="utf-8").replace("{{VERSION}}", VERSION)

    write_extension_target(
        DIST / "chromium",
        boot_js,
        bundle_js,
        background_js,
        popup_js,
        popup_html,
        permissions_js,
        permissions_html,
        is_firefox=False,
        archive_path=DIST / "lv-price-pro-chromium.zip",
    )

    write_extension_target(
        DIST / "firefox",
        boot_js,
        bundle_js,
        background_js,
        popup_js,
        popup_html,
        permissions_js,
        permissions_html,
        is_firefox=True,
        archive_path=DIST / "lv-price-pro-firefox.xpi",
    )

    us_dir = DIST / "userscript"
    us_dir.mkdir(parents=True, exist_ok=True)
    (us_dir / "lv-price-pro.meta.js").write_text(USERSCRIPT_HEADER, encoding="utf-8", newline="\n")
    (us_dir / "lv-price-pro.user.js").write_text(
        USERSCRIPT_HEADER + "\n" + boot_js + "\n" + bundle_js, encoding="utf-8", newline="\n"
    )

    src_zip = DIST / "lv-price-pro-source.zip"
    if src_zip.exists():
        src_zip.unlink()
    with zipfile.ZipFile(src_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for top_file in ("BUILD_AMO.md", "build.py", "README.md", "LICENSE", "scripts/sync_ptac.py"):
            fp = ROOT / top_file
            if fp.is_file():
                write_zip_file(zf, fp, top_file)
        for f in sorted(SRC.rglob("*")):
            if f.is_file() and "__pycache__" not in f.parts:
                write_zip_file(zf, f, f.relative_to(ROOT).as_posix())

    size_kb = len(bundle_js.encode("utf-8")) / 1024.0
    boot_kb = len(boot_js.encode("utf-8")) / 1024.0
    bg_kb = len(background_js.encode("utf-8")) / 1024.0
    print(
        f"Built LV Price Pro v{VERSION} successfully "
        f"({size_kb:.1f} KB content, {boot_kb:.1f} KB boot, {bg_kb:.1f} KB bg):"
    )
    print(f"  - Chromium  : {DIST / 'chromium'} (+ lv-price-pro-chromium.zip)")
    print(f"  - Firefox   : {DIST / 'firefox'} (+ lv-price-pro-firefox.xpi)")
    print(f"  - Userscript: {us_dir / 'lv-price-pro.user.js'} (+ lv-price-pro.meta.js)")
    print(f"  - AMO Source: {src_zip}")


if __name__ == "__main__":
    build()
