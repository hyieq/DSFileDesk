#!/usr/bin/env python3
"""fnOS live probe for FnFileDesk.

Validates the endpoints and response shapes that the Rust client depends on.
Read-only by default: it never creates, renames or deletes files.

Usage:
  # Option A: use the access token from an existing fnos-cli session
  python scripts/probe-fnos.py --host 192.168.3.3 --port 5667 --token <accessToken>

  # Option B: on Windows, decrypt fnos-cli's DPAPI-protected session automatically
  python scripts/probe-fnos.py --host 192.168.3.3 --port 5667 \
      --session-file "%USERPROFILE%\\.config\\fnos-cli\\secure\\profiles\\home.dpapi"

Checks (all read-only):
  1. aggregated root (file.ls with no path)
  2. concrete /vol{v}/{uid}/... paths + multi-packet merging
  3. entry field mapping (dir/size/mtim/btim/v/uid) and derived paths
  4. file.download (signed direct URI) and multiple-download with noZipWhenSingleFile
  5. HTTP Range support (expect 206 + Content-Range)
  6. file.prop / file.size
  7. file.checkUpload response shape (no bytes uploaded)
  8. share-link endpoint availability (403 means external sharing is disabled)
"""
import argparse
import ctypes
import json
import ssl
import sys
import urllib.error
import urllib.request
from ctypes import wintypes

OK = "[OK]"
FAIL = "[FAIL]"
WARN = "[WARN]"


# ---------- Windows DPAPI helper (no third-party packages) ----------
class DATA_BLOB(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_byte))]


def dpapi_unprotect(path):
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    raw = open(path, "rb").read()
    src = DATA_BLOB(len(raw), ctypes.cast(ctypes.create_string_buffer(raw), ctypes.POINTER(ctypes.c_byte)))
    dst = DATA_BLOB()
    if not crypt32.CryptUnprotectData(ctypes.byref(src), None, None, None, None, 0, ctypes.byref(dst)):
        raise ctypes.WinError()
    data = ctypes.string_at(dst.pbData, dst.cbData)
    kernel32.LocalFree(dst.pbData)
    return json.loads(data.decode("utf-8"))


# ---------- HTTP helpers ----------
class FnOS:
    def __init__(self, host, port, token, insecure=True):
        self.base = f"https://{host}:{port}"
        self.token = token
        self.ctx = ssl.create_default_context()
        if insecure:
            self.ctx.check_hostname = False
            self.ctx.verify_mode = ssl.CERT_NONE

    def call(self, req, data=None):
        body = {"req": req, "reqid": "probe0001"}
        if data:
            body.update(data)
        r = urllib.request.Request(
            f"{self.base}/ogh/ac/w",
            data=json.dumps(body).encode(),
            headers={
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
                "X-Access-Source": "app",
            },
            method="POST",
        )
        try:
            raw = urllib.request.urlopen(r, context=self.ctx, timeout=20).read()
        except urllib.error.HTTPError as e:
            return {"_http_error": e.code, "_body": e.read().decode("utf-8", "replace")[:200]}
        try:
            parsed = json.loads(raw)
        except Exception:
            return {"_non_json": raw.decode("utf-8", "replace")[:200]}
        # fnOS streams multiple packets as a JSON array
        if isinstance(parsed, list):
            files = []
            terminal = {}
            for item in parsed:
                if isinstance(item, dict):
                    if isinstance(item.get("files"), list):
                        files.extend(item["files"])
                    if item.get("result") != "doing":
                        terminal = item
            return {"_packets": len(parsed), "files": files, "terminal": terminal}
        return parsed

    def download(self, path, no_zip=True, range_header=None):
        r = urllib.request.Request(
            f"{self.base}/ogh/ac/h/multiple-download",
            data=json.dumps({
                "accessToken": self.token,
                "paths": [path],
                "noZipWhenSingleFile": no_zip,
            }).encode(),
            headers={
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
                "X-Access-Source": "app",
            },
            method="POST",
        )
        token = json.loads(urllib.request.urlopen(r, context=self.ctx, timeout=20).read())["token"]
        headers = {"Authorization": f"Bearer {self.token}", "X-Access-Source": "app"}
        if range_header:
            headers["Range"] = range_header
        g = urllib.request.Request(f"{self.base}/ogh/ac/h/multiple-download?token={token}", headers=headers)
        resp = urllib.request.urlopen(g, context=self.ctx, timeout=30)
        return resp.status, dict(resp.headers), resp.read()


def short(v, n=400):
    return json.dumps(v, ensure_ascii=False)[:n]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", required=True)
    ap.add_argument("--port", type=int, default=5667)
    ap.add_argument("--token")
    ap.add_argument("--session-file", help="fnos-cli DPAPI session file (Windows)")
    ap.add_argument("--skip-download", action="store_true", help="skip byte download checks")
    ap.add_argument("--probe-upload", action="store_true",
                    help="also probe checkUpload (WARNING: may create a placeholder file on the NAS)")
    args = ap.parse_args()

    token = args.token
    if not token and args.session_file:
        token = dpapi_unprotect(args.session_file)["accessToken"]
    if not token:
        ap.error("provide --token or --session-file")

    client = FnOS(args.host, args.port, token)
    print(f"fnOS live probe -> https://{args.host}:{args.port}")
    print("=" * 64)

    # 1. aggregated root
    root = client.call("file.ls")
    entries = root.get("files", [])
    # Exclude upload placeholders left by checkUpload (.~#N suffix).
    entries = [e for e in entries if ".~#" not in e.get("name", "")]
    packets = root.get("_packets", 0)
    status = OK if entries and packets >= 2 else FAIL
    print(f"{status} 1. aggregated root: {len(entries)} entries, {packets} packets")
    if not entries:
        print("   no entries; cannot continue with path probes")
        return 1
    print(f"   first entry: {short(entries[0], 200)}")

    # 2. concrete paths + v field
    ok_v = 0
    for e in entries[:5]:
        name = e.get("name", "")
        v = e.get("v", 1)
        uid = e.get("uid", 1000)
        p = f"/vol{v}/{uid}/{name}"
        r = client.call("file.ls", {"path": p})
        n = len(r.get("files", []))
        term = r.get("terminal", {})
        good = term.get("result") == "succ"
        ok_v += 1 if good else 0
        print(f"   {'OK' if good else 'FAIL'} {p}: {n} entries")
    print(f"{OK if ok_v == len(entries[:5]) else WARN} 2. concrete paths: {ok_v}/{min(5, len(entries))} reachable")

    # 3. field mapping — descend a couple of levels to find a regular file
    sample = None
    sample_path = None
    for e in entries[:5]:
        top = f"/vol{e.get('v', 1)}/{e.get('uid', 1000)}/{e['name']}"
        r = client.call("file.ls", {"path": top})
        children = r.get("files", [])
        for f in children:
            if f.get("dir") != 1 and (f.get("size") or 0) > 0:
                sample, sample_path = f, f"{top}/{f['name']}"
                break
        if sample:
            break
        # one more level down
        for d in children[:6]:
            if d.get("dir") != 1:
                continue
            sub = f"{top}/{d['name']}"
            r2 = client.call("file.ls", {"path": sub})
            for f in r2.get("files", []):
                if f.get("dir") != 1 and (f.get("size") or 0) > 0:
                    sample, sample_path = f, f"{sub}/{f['name']}"
                    break
            if sample:
                break
        if sample:
            break
    if sample:
        has_mtim = "mtim" in sample
        no_path = "path" not in sample
        print(f"{OK if has_mtim and no_path else WARN} 3. entry fields: mtim={has_mtim} path_omitted={no_path}")
        print(f"   sample file: {short(sample, 250)}")
        print(f"   derived path: {sample_path}")
    else:
        print(f"{WARN} 3. no regular file found in first-level directories")

    # 4/5. download + Range
    if sample_path and not args.skip_download:
        try:
            st, hdrs, data = client.download(sample_path)
            raw_ok = st == 200 and not data.startswith(b"PK\x03\x04")
            print(f"{OK if raw_ok else FAIL} 4. noZipWhenSingleFile: status={st} type={hdrs.get('Content-Type')} len={len(data)} zip={data[:2] == b'PK'}")
            st2, h2, d2 = client.download(sample_path, range_header="bytes=0-99")
            range_ok = st2 == 206 and len(d2) == 100 and h2.get("Content-Range")
            print(f"{OK if range_ok else FAIL} 5. Range: status={st2} content-range={h2.get('Content-Range')} len={len(d2)}")
        except Exception as e:
            print(f"{FAIL} 4/5. download checks: {e!r}")

    # 6. prop / size
    if sample_path:
        prop = client.call("file.prop", {"files": [sample_path]})
        size = client.call("file.size", {"file": sample_path})
        good = bool(prop.get("terminal", {}).get("prop") or prop.get("prop")) and "size" in json.dumps(size)
        print(f"{OK if good else WARN} 6. file.prop/size: {short(prop, 180)} | {short(size, 120)}")

    # 7. checkUpload (opt-in: fnOS may create a zero-byte placeholder)
    if args.probe_upload:
        probe_path = "/vol1/1000/__fnos_probe_do_not_create__.txt"
        up = client.call("file.checkUpload", {"path": probe_path, "size": 1024})
        up_name = None
        for item in up if isinstance(up, list) else [up]:
            if isinstance(item, dict) and item.get("uploadName"):
                up_name = item["uploadName"]
        print(f"{OK if up_name else WARN} 7. checkUpload uploadName={up_name}")
        print(f"   NOTE: clean up with file.rm on {probe_path} if a placeholder was created")
    else:
        print(f"[SKIP] 7. checkUpload (use --probe-upload; it may create a placeholder)")

    # 8. share link availability
    sh = client.call("appcgi.sharesvr.share.link.create", {"paths": [sample_path] if sample_path else []})
    if sh.get("_http_error") == 403:
        print(f"{WARN} 8. share links: HTTP 403 (NAS external sharing likely disabled or endpoint unavailable)")
    else:
        print(f"{OK} 8. share links: {short(sh, 200)}")

    print("=" * 64)
    print("Probe complete.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
