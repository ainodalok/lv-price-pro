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
import http.client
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


class AmoHttpError(RuntimeError):
    def __init__(self, code: int, method: str, url: str, body: str):
        super().__init__(f"HTTP {code} {method} {url}: {body}")
        self.code = code
        self.method = method
        self.url = url
        self.body = body


class CrossHostSafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Strip Authorization header whenever redirecting across hosts/origins (prevents JWT leak to CDN/S3)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is not None:
            old_u = urllib.parse.urlparse(req.full_url)
            new_u = urllib.parse.urlparse(new_req.full_url)
            old_origin = (old_u.scheme.lower(), (old_u.hostname or "").lower(), old_u.port)
            new_origin = (new_u.scheme.lower(), (new_u.hostname or "").lower(), new_u.port)
            if old_origin != new_origin:
                for hdr_dict in (new_req.headers, new_req.unredirected_hdrs):
                    for hdr_name in list(hdr_dict.keys()):
                        if hdr_name.lower() == "authorization":
                            del hdr_dict[hdr_name]
        return new_req


HTTP_OPENER = urllib.request.build_opener(CrossHostSafeRedirectHandler())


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
    send_auth: bool | None = None,
):
    if send_auth is None:
        send_auth = (urllib.parse.urlparse(url).hostname or "").lower() == "addons.mozilla.org"
    headers = {
        "User-Agent": "LVPricePro-AMO-Signer/1.5",
    }
    if send_auth:
        headers["Authorization"] = f"JWT {make_jwt(issuer, secret)}"
    if content_type:
        headers["Content-Type"] = content_type
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with HTTP_OPENER.open(req, timeout=60) as resp:
            raw = resp.read()
            return json.loads(raw.decode("utf-8")) if expect_json else raw
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        raise AmoHttpError(e.code, method, url, err_body) from e


def api_request_with_retry(
    method: str,
    url: str,
    issuer: str,
    secret: str,
    body: bytes | None = None,
    content_type: str | None = None,
    expect_json: bool = True,
    max_retries: int = 3,
    send_auth: bool | None = None,
):
    """Retry transient network/timeout/HTTPConnection errors up to `max_retries` times."""
    for attempt in range(max_retries + 1):
        try:
            return api_request(
                method,
                url,
                issuer,
                secret,
                body=body,
                content_type=content_type,
                expect_json=expect_json,
                send_auth=send_auth,
            )
        except (urllib.error.URLError, TimeoutError, http.client.HTTPException) as exc:
            if isinstance(exc, urllib.error.HTTPError) or attempt >= max_retries:
                raise
            wait_s = 2 * (attempt + 1)
            print(f"    Transient error ({exc}); retrying in {wait_s}s ({attempt + 1}/{max_retries})...")
            time.sleep(wait_s)


def find_gh_cli() -> str | None:
    which = shutil.which("gh")
    if which:
        return which
    win_default = Path(r"C:\Program Files\GitHub CLI\gh.exe")
    if win_default.exists():
        return str(win_default)
    return None


def update_firefox_updates_json(
    guid: str,
    version: str,
    xpi_sha256: str,
    gecko_min: str = "140.0",
    android_min: str = "142.0",
) -> Path:
    """Upsert the signed XPI entry in repo-root updates.json for Firefox self-hosted auto-updates."""
    updates_path = ROOT / "updates.json"
    if updates_path.exists():
        data = json.loads(updates_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            data = {}
    else:
        data = {}

    addons = data.setdefault("addons", {})
    addon_entry = addons.setdefault(guid, {})
    updates = addon_entry.setdefault("updates", [])

    new_entry = {
        "version": version,
        "update_link": (
            f"https://github.com/ainodalok/lv-price-pro/releases/download/"
            f"v{version}/lv-price-pro-{version}-firefox-signed.xpi"
        ),
        "update_hash": f"sha256:{xpi_sha256}",
        "applications": {
            "gecko": {
                "strict_min_version": gecko_min,
            },
            "gecko_android": {
                "strict_min_version": android_min,
            },
        },
    }

    replaced = False
    for idx, item in enumerate(updates):
        if isinstance(item, dict) and item.get("version") == version:
            updates[idx] = new_entry
            replaced = True
            break
    if not replaced:
        updates.append(new_entry)

    updates_path.write_text(
        json.dumps(data, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    return updates_path


def main():
    issuer, secret = load_credentials()

    manifest_path = DIST / "firefox" / "manifest.json"
    xpi_path = DIST / "lv-price-pro-firefox.xpi"
    src_path = DIST / "lv-price-pro-source.zip"

    fresh_build = "--no-build" not in sys.argv
    if fresh_build:
        print("Building fresh dist/ via build.py...")
        subprocess.run([sys.executable, str(ROOT / "build.py")], check=True)
    elif not manifest_path.exists() or not xpi_path.exists():
        raise RuntimeError("Missing dist/ artifacts and --no-build was passed.")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    version = manifest["version"]
    bss = manifest["browser_specific_settings"]
    guid = bss["gecko"]["id"]
    gecko_min = bss["gecko"].get("strict_min_version", "140.0")
    android_min = bss.get("gecko_android", {}).get("strict_min_version", "142.0")
    print(f"Submitting {guid} v{version} (unlisted) to Mozilla AMO...")

    # Step 1: Upload unsigned XPI for validation
    body, ctype = encode_multipart(
        {"channel": "unlisted"},
        {"upload": (xpi_path.name, xpi_path.read_bytes(), "application/x-xpinstall")},
    )
    upload = api_request("POST", f"{AMO_BASE}/addons/upload/", issuer, secret, body, ctype)
    upload_uuid = upload["uuid"]
    print(f"  Upload UUID: {upload_uuid} (waiting for AMO validator...)")

    # Step 2: Poll upload validation (with transient error retries)
    for _ in range(45):
        if upload.get("processed"):
            break
        time.sleep(2)
        upload = api_request_with_retry("GET", f"{AMO_BASE}/addons/upload/{upload_uuid}/", issuer, secret)

    if not upload.get("processed"):
        raise RuntimeError("Timed out waiting for AMO upload validation.")
    if not upload.get("valid"):
        msgs = upload.get("validation", {}).get("messages", [])
        raise RuntimeError(f"AMO validation FAILED:\n{json.dumps(msgs, indent=2, ensure_ascii=False)}")
    print("  Validation PASSED (0 errors).")

    # Step 3: Create unlisted version (with 404 first-time addon creation & 400/409 already-exists resume)
    guid_enc = urllib.parse.quote(guid, safe="")
    version_enc = urllib.parse.quote(version, safe="")
    approval_notes = "Zero-dependency vanilla JS bundle built with Python 3.10+ stdlib via build.py (see BUILD_AMO.md)."
    ver_fields = {
        "upload": upload_uuid,
        "approval_notes": approval_notes,
    }
    ver_files = {}
    if src_path.exists():
        ver_files["source"] = (src_path.name, src_path.read_bytes(), "application/zip")

    vbody, vctype = encode_multipart(ver_fields, ver_files)
    ver_url = f"{AMO_BASE}/addons/addon/{guid_enc}/versions/"
    try:
        ver_obj = api_request("POST", ver_url, issuer, secret, vbody, vctype)
        ver_id = ver_obj["id"]
        print(f"  Version created (id={ver_id}). Waiting for Mozilla signing...")
    except AmoHttpError as e:
        if e.code == 404:
            print("  Add-on not found on AMO (HTTP 404); registering via POST /api/v5/addons/addon/...")
            addon_payload = json.dumps(
                {
                    "version": {
                        "upload": upload_uuid,
                        "approval_notes": approval_notes,
                    }
                }
            ).encode("utf-8")
            addon_obj = api_request(
                "POST",
                f"{AMO_BASE}/addons/addon/",
                issuer,
                secret,
                addon_payload,
                "application/json",
            )
            ver_obj = (
                addon_obj.get("latest_unlisted_version")
                or addon_obj.get("current_version")
                or api_request_with_retry(
                    "GET",
                    f"{AMO_BASE}/addons/addon/{guid_enc}/versions/{version_enc}/",
                    issuer,
                    secret,
                )
            )
            ver_id = ver_obj["id"]
            if src_path.exists():
                sbody, sctype = encode_multipart(
                    {},
                    {"source": (src_path.name, src_path.read_bytes(), "application/zip")},
                )
                ver_obj = api_request(
                    "PATCH",
                    f"{AMO_BASE}/addons/addon/{guid_enc}/versions/{ver_id}/",
                    issuer,
                    secret,
                    sbody,
                    sctype,
                )
            print(f"  Add-on registered & version created (id={ver_id}). Waiting for Mozilla signing...")
        elif e.code in (400, 409) and ("already exists" in e.body.lower() or "duplicate" in e.body.lower()):
            print(f"  Version {version} already exists on AMO (HTTP {e.code}); resuming status polling...")
            ver_obj = api_request_with_retry(
                "GET",
                f"{AMO_BASE}/addons/addon/{guid_enc}/versions/{version_enc}/",
                issuer,
                secret,
            )
            ver_id = ver_obj["id"]
        else:
            raise

    # Step 4: Poll version status until signed file URL is ready (up to 7.5 min, with transient error retries)
    file_url = None
    for attempt in range(150):
        fobj = ver_obj.get("file") or {}
        status = fobj.get("status", "")
        url = fobj.get("url") or ""
        if status == "public" and url:
            file_url = url
            break
        if status in ("disabled", "rejected"):
            raise RuntimeError(f"AMO rejected version (status={status}): {json.dumps(ver_obj, ensure_ascii=False)}")
        if attempt % 10 == 0:
            print(f"    status={status or 'pending'} ({attempt * 3}s)...")
        time.sleep(3)
        ver_obj = api_request_with_retry(
            "GET",
            f"{AMO_BASE}/addons/addon/{guid_enc}/versions/{ver_id}/",
            issuer,
            secret,
        )

    if not file_url:
        raise RuntimeError(f"Timed out waiting for signed XPI. Last state: {json.dumps(ver_obj, ensure_ascii=False)}")

    # Step 5: Download signed XPI & verify META-INF/mozilla.rsa
    print(f"  Downloading signed XPI from {file_url} ...")
    signed_bytes = api_request_with_retry("GET", file_url, issuer, secret, expect_json=False)

    RELEASE.mkdir(parents=True, exist_ok=True)
    out_xpi = RELEASE / f"lv-price-pro-{version}-firefox-signed.xpi"
    out_xpi.write_bytes(signed_bytes)

    with zipfile.ZipFile(out_xpi) as zf:
        names = set(zf.namelist())
        if "META-INF/mozilla.rsa" not in names:
            raise RuntimeError("Downloaded XPI is missing META-INF/mozilla.rsa signature!")
    xpi_sha256 = hashlib.sha256(signed_bytes).hexdigest()
    print(f"  Signed & verified: {out_xpi} ({len(signed_bytes) / 1024:.1f} KB, META-INF/mozilla.rsa OK)")

    # Auto-update Firefox self-hosted updates.json with the verified XPI sha256
    updates_path = update_firefox_updates_json(guid, version, xpi_sha256, gecko_min, android_min)
    print(f"  Updated {updates_path.name} (v{version}, sha256:{xpi_sha256[:16]}...)")

    # Stage sibling release artifacts (versioned + stable latest userscript filenames for @updateURL/@downloadURL)
    versioned_staging = [
        (DIST / "lv-price-pro-chromium.zip", RELEASE / f"lv-price-pro-{version}-chromium.zip"),
        (DIST / "userscript" / "lv-price-pro.user.js", RELEASE / f"lv-price-pro-{version}.user.js"),
    ]
    for src_artifact, dst_artifact in versioned_staging:
        if src_artifact.exists() and (fresh_build or not dst_artifact.exists()):
            shutil.copy2(src_artifact, dst_artifact)
            print(f"  Staged {src_artifact.relative_to(ROOT)} -> {dst_artifact.relative_to(ROOT)}")

    latest_user_js = RELEASE / "lv-price-pro.user.js"
    latest_meta_js = RELEASE / "lv-price-pro.meta.js"
    latest_staging = [
        (DIST / "userscript" / "lv-price-pro.user.js", latest_user_js),
        (DIST / "userscript" / "lv-price-pro.meta.js", latest_meta_js),
    ]
    for src_artifact, dst_artifact in latest_staging:
        if src_artifact.exists():
            shutil.copy2(src_artifact, dst_artifact)
            print(f"  Staged {src_artifact.relative_to(ROOT)} -> {dst_artifact.relative_to(ROOT)}")

    # Step 6: Update SHA256SUMS and attach to GitHub Release v{version}
    sums_path = RELEASE / f"SHA256SUMS-{version}.txt"
    rel_files = [
        f"lv-price-pro-{version}-firefox-signed.xpi",
        f"lv-price-pro-{version}-chromium.zip",
        f"lv-price-pro-{version}.user.js",
        "lv-price-pro.user.js",
        "lv-price-pro.meta.js",
    ]
    sum_lines = []
    for fname in rel_files:
        fp = RELEASE / fname
        if fp.exists():
            digest = hashlib.sha256(fp.read_bytes()).hexdigest()
            sum_lines.append(f"{digest}  {fname}")
    sums_path.write_text("\n".join(sum_lines) + "\n", encoding="utf-8", newline="\n")
    print("  Updated SHA256SUMS:\n" + "\n".join("    " + l for l in sum_lines))

    upload_assets = [str(out_xpi)]
    for extra_asset in (latest_user_js, latest_meta_js):
        if extra_asset.exists():
            upload_assets.append(str(extra_asset))
    upload_assets.append(f"{sums_path}#SHA256SUMS.txt")

    gh = find_gh_cli()
    if gh and "--no-gh" not in sys.argv:
        tag = f"v{version}"
        gh_cmd = [gh, "release", "upload", tag, *upload_assets, "--clobber"]
        print(f"  Uploading signed XPI, userscript latest assets & SHA256SUMS to GitHub Release {tag}...")
        try:
            subprocess.run(gh_cmd, cwd=str(ROOT), check=True)
            print(f"  DONE! Signed Firefox XPI & userscript auto-update assets are now live on GitHub Release {tag}.")
        except (subprocess.CalledProcessError, OSError) as exc:
            quoted = " ".join(f'"{a}"' for a in upload_assets)
            manual_cmd = f"gh release upload {tag} {quoted} --clobber"
            print(f"  WARNING: GitHub Release upload failed ({exc}).", file=sys.stderr)
            print("  Signed XPI and SHA256SUMS are preserved locally in release/.", file=sys.stderr)
            print(f"  Run manually to finish upload:\n    {manual_cmd}", file=sys.stderr)
    else:
        print("  Skipped GitHub Release upload (--no-gh or gh CLI not found).")

    print("\n  IMPORTANT — Publish Firefox auto-update manifest so clients receive v" + version + ":")
    print(f'    git add updates.json && git commit -m "chore: update Firefox updates.json for v{version}" && git push')


if __name__ == "__main__":
    main()
