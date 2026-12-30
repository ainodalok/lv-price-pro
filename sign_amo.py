#!/usr/bin/env python3
"""
Zero-dependency Mozilla AMO API v5 unlisted signing & GitHub Release uploader for LV Price Pro.
Uses only Python 3.10+ standard library (HS256 JWT + multipart/form-data + urllib).

Setup (one-time):
  1. Open https://addons.mozilla.org/developers/addon/api/key/
  2. Click "Generate new credentials" to get JWT issuer & JWT secret.
  3. Put them into the local gitignored `.env.amo` file (or set env vars AMO_JWT_ISSUER / AMO_JWT_SECRET):
       AMO_JWT_ISSUER=user:12345678:123
       AMO_JWT_SECRET=your_64_hex_secret
  4. Run: python sign_amo.py
"""

import base64
import hashlib
import hmac
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DIST = ROOT / "dist"
RELEASE = ROOT / "release"
AMO_BASE = "https://addons.mozilla.org/api/v5"


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def make_jwt(issuer: str, secret: str) -> str:
    now = int(time.time())
    header = b64url(json.dumps({"typ": "JWT", "alg": "HS256"}, separators=(",", ":")).encode("utf-8"))
    payload = b64url(
        json.dumps(
            {"iss": issuer, "jti": uuid.uuid4().hex, "iat": now, "exp": now + 240},
            separators=(",", ":"),
        ).encode("utf-8")
    )
    signing_input = f"{header}.{payload}".encode("ascii")
    sig = b64url(hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest())
    return f"{header}.{payload}.{sig}"


def load_credentials() -> tuple[str, str]:
    issuer = os.environ.get("AMO_JWT_ISSUER", "").strip()
    secret = os.environ.get("AMO_JWT_SECRET", "").strip()

    env_file = ROOT / ".env.amo"
    if (not issuer or not secret) and env_file.exists():
        for raw_line in env_file.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k == "AMO_JWT_ISSUER" and not issuer:
                issuer = v
            elif k == "AMO_JWT_SECRET" and not secret:
                secret = v

    if not issuer or not secret:
        print("ERROR: Missing AMO_JWT_ISSUER / AMO_JWT_SECRET.", file=sys.stderr)
        print("Get them at: https://addons.mozilla.org/developers/addon/api/key/", file=sys.stderr)
        print(f"And paste into: {env_file}", file=sys.stderr)
        sys.exit(2)
    return issuer, secret


def encode_multipart(fields: dict[str, str], files: dict[str, tuple[str, bytes, str]]) -> tuple[bytes, str]:
    boundary = f"----lvpp{uuid.uuid4().hex}"
    chunks: list[bytes] = []
    for name, val in fields.items():
        chunks.append(f"--{boundary}\r\n".encode("ascii"))
        chunks.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8"))
        chunks.append(str(val).encode("utf-8"))
        chunks.append(b"\r\n")
    for name, (filename, data, content_type) in files.items():
        chunks.append(f"--{boundary}\r\n".encode("ascii"))
        chunks.append(
            f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'.encode("utf-8")
        )
        chunks.append(f"Content-Type: {content_type}\r\n\r\n".encode("ascii"))
        chunks.append(data)
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("ascii"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def api_request(
    method: str,
    url: str,
    issuer: str,
    secret: str,
    body: bytes | None = None,
    content_type: str | None = None,
    expect_json: bool = True,
):
    headers = {
        "Authorization": f"JWT {make_jwt(issuer, secret)}",
        "User-Agent": "LVPricePro-AMO-Signer/1.2",
    }
    if content_type:
        headers["Content-Type"] = content_type
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read()
            return json.loads(raw.decode("utf-8")) if expect_json else raw
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {e.code} {method} {url}: {err_body}") from e


def find_gh_cli() -> str | None:
    which = shutil.which("gh")
    if which:
        return which
    win_default = Path(r"C:\Program Files\GitHub CLI\gh.exe")
    if win_default.exists():
        return str(win_default)
    return None


def main():
    issuer, secret = load_credentials()

    manifest_path = DIST / "firefox" / "manifest.json"
    xpi_path = DIST / "lv-price-pro-firefox.xpi"
    src_path = DIST / "lv-price-pro-source.zip"
    if not manifest_path.exists() or not xpi_path.exists():
        print("Building fresh dist/ first...")
        subprocess.run([sys.executable, str(ROOT / "build.py")], check=True)

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    version = manifest["version"]
    guid = manifest["browser_specific_settings"]["gecko"]["id"]
    print(f"Submitting {guid} v{version} (unlisted) to Mozilla AMO...")

    # Step 1: Upload unsigned XPI for validation
    body, ctype = encode_multipart(
        {"channel": "unlisted"},
        {"upload": (xpi_path.name, xpi_path.read_bytes(), "application/x-xpinstall")},
    )
    upload = api_request("POST", f"{AMO_BASE}/addons/upload/", issuer, secret, body, ctype)
    upload_uuid = upload["uuid"]
    print(f"  Upload UUID: {upload_uuid} (waiting for AMO validator...)")

    # Step 2: Poll upload validation
    for _ in range(45):
        if upload.get("processed"):
            break
        time.sleep(2)
        upload = api_request("GET", f"{AMO_BASE}/addons/upload/{upload_uuid}/", issuer, secret)

    if not upload.get("processed"):
        raise RuntimeError("Timed out waiting for AMO upload validation.")
    if not upload.get("valid"):
        msgs = upload.get("validation", {}).get("messages", [])
        raise RuntimeError(f"AMO validation FAILED:\n{json.dumps(msgs, indent=2, ensure_ascii=False)}")
    print("  Validation PASSED (0 errors).")

    # Step 3: Create unlisted version (attaching clean source zip as well)
    guid_enc = urllib.parse.quote(guid, safe="")
    ver_fields = {
        "upload": upload_uuid,
        "approval_notes": "Zero-dependency vanilla JS bundle built with Python 3.10+ stdlib via build.py.",
    }
    ver_files = {}
    if src_path.exists():
        ver_files["source"] = (src_path.name, src_path.read_bytes(), "application/zip")

    vbody, vctype = encode_multipart(ver_fields, ver_files)
    ver_url = f"{AMO_BASE}/addons/addon/{guid_enc}/versions/"
    ver_obj = api_request("POST", ver_url, issuer, secret, vbody, vctype)
    ver_id = ver_obj["id"]
    print(f"  Version created (id={ver_id}). Waiting for Mozilla signing...")

    # Step 4: Poll version status until signed file URL is ready
    file_url = None
    for attempt in range(60):
        fobj = ver_obj.get("file") or {}
        status = fobj.get("status", "")
        url = fobj.get("url") or ""
        if status == "public" and url:
            file_url = url
            break
        if status in ("disabled", "rejected"):
            raise RuntimeError(f"AMO rejected version (status={status}): {json.dumps(ver_obj, ensure_ascii=False)}")
        if attempt % 5 == 0:
            print(f"    status={status or 'pending'} ({attempt * 3}s)...")
        time.sleep(3)
        ver_obj = api_request("GET", f"{AMO_BASE}/addons/addon/{guid_enc}/versions/{ver_id}/", issuer, secret)

    if not file_url:
        raise RuntimeError(f"Timed out waiting for signed XPI. Last state: {json.dumps(ver_obj, ensure_ascii=False)}")

    # Step 5: Download signed XPI & verify META-INF/mozilla.rsa
    print(f"  Downloading signed XPI from {file_url} ...")
    signed_bytes = api_request("GET", file_url, issuer, secret, expect_json=False)

    RELEASE.mkdir(parents=True, exist_ok=True)
    out_xpi = RELEASE / f"lv-price-pro-{version}-firefox-signed.xpi"
    out_xpi.write_bytes(signed_bytes)

    with zipfile.ZipFile(out_xpi) as zf:
        names = set(zf.namelist())
        if "META-INF/mozilla.rsa" not in names:
            raise RuntimeError("Downloaded XPI is missing META-INF/mozilla.rsa signature!")
    print(f"  Signed & verified: {out_xpi} ({len(signed_bytes) / 1024:.1f} KB, META-INF/mozilla.rsa OK)")

    # Step 6: Update SHA256SUMS and attach to GitHub Release v{version}
    sums_path = RELEASE / f"SHA256SUMS-{version}.txt"
    rel_files = [
        f"lv-price-pro-{version}-firefox-signed.xpi",
        f"lv-price-pro-{version}-chromium.zip",
        f"lv-price-pro-{version}.user.js",
    ]
    sum_lines = []
    for fname in rel_files:
        fp = RELEASE / fname
        if fp.exists():
            digest = hashlib.sha256(fp.read_bytes()).hexdigest()
            sum_lines.append(f"{digest}  {fname}")
    sums_path.write_text("\n".join(sum_lines) + "\n", encoding="utf-8")
    print("  Updated SHA256SUMS:\n" + "\n".join("    " + l for l in sum_lines))

    gh = find_gh_cli()
    if gh and "--no-gh" not in sys.argv:
        tag = f"v{version}"
        print(f"  Uploading signed XPI & SHA256SUMS to GitHub Release {tag}...")
        subprocess.run(
            [
                gh,
                "release",
                "upload",
                tag,
                str(out_xpi),
                f"{sums_path}#SHA256SUMS.txt",
                "--clobber",
            ],
            cwd=str(ROOT),
            check=True,
        )
        print(f"  DONE! Signed Firefox XPI is now live on GitHub Release {tag}.")
    else:
        print("  Skipped GitHub Release upload (--no-gh or gh CLI not found).")


if __name__ == "__main__":
    main()
