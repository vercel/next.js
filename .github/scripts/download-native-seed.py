#!/usr/bin/env python3
"""Select dirty crates and download/extract canary incremental seeds in parallel."""

from __future__ import annotations

import argparse
import concurrent.futures
import glob
import http.client
import io
import json
import os
import re
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import zipfile
from typing import Dict, Iterable, List, Optional, Sequence, Set, Tuple

try:
    import tomllib  # Python 3.11+
except ImportError:  # pragma: no cover
    tomllib = None  # type: ignore


def _parse_cargo_toml(path: str) -> Tuple[Optional[str], Set[str]]:
    if tomllib is not None:
        with open(path, "rb") as f:
            data = tomllib.load(f)
        pkg = data.get("package", {}).get("name")
        if not pkg:
            return None, set()
        deps: Set[str] = set()

        def collect(tbl: object) -> None:
            if not isinstance(tbl, dict):
                return
            for k, v in tbl.items():
                if isinstance(v, dict) and isinstance(v.get("package"), str):
                    deps.add(v["package"])
                else:
                    deps.add(k)

        collect(data.get("dependencies"))
        collect(data.get("build-dependencies"))
        targets = data.get("target")
        if isinstance(targets, dict):
            for t in targets.values():
                if isinstance(t, dict):
                    collect(t.get("dependencies"))
                    collect(t.get("build-dependencies"))
        return pkg, deps

    with open(path, "r", encoding="utf-8") as f:
        text = f.read()
    m = re.search(r'(?ms)^\[package\].*?^name\s*=\s*"([^"]+)"', text)
    if not m:
        return None, set()
    non_dev = re.split(r"^\[dev-dependencies\]", text, flags=re.M)[0]
    deps = set()
    for line in non_dev.splitlines():
        dm = re.match(r"^\s*([a-zA-Z0-9_-]+)\s*=", line)
        if dm:
            deps.add(dm.group(1))
    return m.group(1), deps


def compute_dirty_crates(
    repo_root: str, changed_files: Sequence[str], seeded_crates: Sequence[str]
) -> List[str]:
    seeded_order = list(seeded_crates)
    seeded_set = set(seeded_order)
    if not changed_files:
        return []

    patterns = [
        os.path.join(repo_root, "crates", "*", "Cargo.toml"),
        os.path.join(repo_root, "turbopack", "crates", "*", "Cargo.toml"),
    ]
    dir_to_pkg: Dict[str, str] = {}
    raw_deps: Dict[str, Set[str]] = {}
    for pattern in patterns:
        for manifest in sorted(glob.glob(pattern)):
            rel_dir = os.path.relpath(os.path.dirname(manifest), repo_root).replace(
                os.sep, "/"
            )
            pkg, deps = _parse_cargo_toml(manifest)
            if pkg:
                dir_to_pkg[rel_dir] = pkg
                raw_deps[pkg] = deps

    ws_pkgs = set(raw_deps)
    rdeps: Dict[str, Set[str]] = {p: set() for p in ws_pkgs}
    for pkg, ds in raw_deps.items():
        for d in ds & ws_pkgs:
            if d != pkg:
                rdeps[d].add(pkg)

    # Sort longest path prefix first so nested directories match cleanly.
    sorted_dirs = sorted(dir_to_pkg.items(), key=lambda kv: len(kv[0]), reverse=True)
    changed_pkgs: Set[str] = set()
    for raw_path in changed_files:
        p = raw_path.strip().replace("\\", "/")
        if not p:
            continue
        matched = False
        for d, pkg in sorted_dirs:
            if p == d or p.startswith(d + "/"):
                changed_pkgs.add(pkg)
                matched = True
                break
        if not matched:
            # Workspace-wide or unmapped file (Cargo.toml, .cargo/*, etc.):
            # conservatively restore every seeded crate.
            return seeded_order

    dirty_pkgs: Set[str] = set()
    stack = list(changed_pkgs)
    while stack:
        cur = stack.pop()
        if cur in dirty_pkgs:
            continue
        dirty_pkgs.add(cur)
        stack.extend(rdeps.get(cur, ()))

    dirty_crates = {pkg.replace("-", "_") for pkg in dirty_pkgs} & seeded_set
    # next-napi-bindings embeds git HEAD via vergen, so it rebuilds on every PR.
    if "next_napi_bindings" in seeded_set:
        dirty_crates.add("next_napi_bindings")

    return [c for c in seeded_order if c in dirty_crates]


class _ConnPool:
    """Thread-local persistent HTTP(S) connection pool for one origin."""

    def __init__(self, url: str, timeout: float = 20.0) -> None:
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme not in ("https", "http") or not parsed.hostname:
            raise ValueError(f"Unsupported URL scheme or host: {parsed.scheme}")
        self.scheme = parsed.scheme
        self.host = parsed.hostname
        self.port = parsed.port or (443 if parsed.scheme == "https" else 80)
        self.target = parsed.path or "/"
        if parsed.query:
            self.target += "?" + parsed.query
        self.timeout = timeout
        self._ssl_ctx = ssl.create_default_context() if parsed.scheme == "https" else None
        self._local = threading.local()
        self._conns: List[http.client.HTTPConnection] = []
        self._lock = threading.Lock()

    def _new_conn(self) -> http.client.HTTPConnection:
        if self.scheme == "https":
            conn: http.client.HTTPConnection = http.client.HTTPSConnection(
                self.host, self.port, timeout=self.timeout, context=self._ssl_ctx
            )
        else:
            conn = http.client.HTTPConnection(self.host, self.port, timeout=self.timeout)
        with self._lock:
            self._conns.append(conn)
        return conn

    def _get_conn(self) -> http.client.HTTPConnection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = self._new_conn()
            self._local.conn = conn
        return conn

    def _reset_conn(self) -> None:
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
            self._local.conn = None

    def head(self) -> Tuple[int, Dict[str, str]]:
        for attempt in range(3):
            conn = self._get_conn()
            try:
                conn.request("HEAD", self.target, headers={"Connection": "keep-alive"})
                resp = conn.getresponse()
                resp.read()
                headers = {k.lower(): v for k, v in resp.getheaders()}
                return resp.status, headers
            except Exception:
                self._reset_conn()
                if attempt == 2:
                    raise
        raise RuntimeError("unreachable")

    def get_range(self, start: int, end_inclusive: int) -> bytes:
        expected = end_inclusive - start + 1
        req_headers = {
            "Range": f"bytes={start}-{end_inclusive}",
            "Connection": "keep-alive",
        }
        for attempt in range(3):
            conn = self._get_conn()
            try:
                conn.request("GET", self.target, headers=req_headers)
                resp = conn.getresponse()
                data = resp.read()
                if resp.status not in (200, 206):
                    raise RuntimeError(f"Range GET returned HTTP {resp.status}")
                if resp.status == 200:
                    data = data[start : end_inclusive + 1]
                if len(data) != expected:
                    raise RuntimeError(
                        f"Short range read: got {len(data)} bytes, expected {expected}"
                    )
                return data
            except Exception:
                self._reset_conn()
                if attempt == 2:
                    raise
                time.sleep(0.2 * (attempt + 1))
        raise RuntimeError("unreachable")

    def close_all(self) -> None:
        with self._lock:
            for c in self._conns:
                try:
                    c.close()
                except Exception:
                    pass
            self._conns.clear()


class _RemoteRangeFile(io.RawIOBase):
    """Minimal seekable file over HTTP Range requests with a prefetched tail window."""

    def __init__(self, pool: _ConnPool, size: int, tail_bytes: int = 131072) -> None:
        self._pool = pool
        self._size = size
        self._pos = 0
        self._tail_start = max(0, size - tail_bytes)
        self._tail = (
            pool.get_range(self._tail_start, size - 1) if size > 0 else b""
        )

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def tell(self) -> int:
        return self._pos

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        if whence == io.SEEK_SET:
            new_pos = offset
        elif whence == io.SEEK_CUR:
            new_pos = self._pos + offset
        elif whence == io.SEEK_END:
            new_pos = self._size + offset
        else:
            raise ValueError(f"Invalid whence: {whence}")
        if new_pos < 0:
            raise ValueError("Negative seek position")
        self._pos = new_pos
        return self._pos

    def read(self, n: int = -1) -> bytes:
        if self._pos >= self._size:
            return b""
        if n is None or n < 0:
            end = self._size
        else:
            end = min(self._size, self._pos + n)
        if end <= self._pos:
            return b""
        if self._pos >= self._tail_start:
            rel_start = self._pos - self._tail_start
            rel_end = end - self._tail_start
            chunk = self._tail[rel_start:rel_end]
        else:
            chunk = self._pool.get_range(self._pos, end - 1)
        self._pos += len(chunk)
        return chunk


def _resolve_entry_data_range(
    pool: _ConnPool, info: zipfile.ZipInfo
) -> Tuple[int, int]:
    if info.compress_type != zipfile.ZIP_STORED:
        raise RuntimeError(
            f"ZIP entry {info.filename} is compressed (method {info.compress_type}), expected STORE"
        )
    hdr = pool.get_range(info.header_offset, info.header_offset + 29)
    sig, _, _, _, _, _, _, _, _, fname_len, extra_len = struct.unpack("<IHHHHHIIIHH", hdr)
    if sig != 0x04034B50:
        raise RuntimeError(f"Invalid ZIP local header signature for {info.filename}")
    data_offset = info.header_offset + 30 + fname_len + extra_len
    return data_offset, info.compress_size


def _start_extract(
    zst_path: str, dest_dir: str, members: Optional[Sequence[str]] = None
) -> Tuple[subprocess.Popen, subprocess.Popen]:
    zstd_cmd = ["zstd", "-d", "-q", "-c", zst_path]
    tar_cmd = ["tar", "-xf", "-", "-C", dest_dir]
    if members:
        tar_cmd.extend(members)
    p1 = subprocess.Popen(zstd_cmd, stdout=subprocess.PIPE)
    assert p1.stdout is not None
    p2 = subprocess.Popen(tar_cmd, stdin=p1.stdout)
    p1.stdout.close()
    return p1, p2


def download_and_extract(
    url: str,
    dest_dir: str,
    tmp_dir: str,
    crates: Sequence[str],
    workers: int,
    chunk_mb: int,
) -> Dict[str, object]:
    os.makedirs(dest_dir, exist_ok=True)
    os.makedirs(tmp_dir, exist_ok=True)
    chunk_size = max(1, chunk_mb) * 1024 * 1024

    pool = _ConnPool(url)
    try:
        t0 = time.monotonic()
        status, headers = pool.head()
        if status != 200:
            raise RuntimeError(f"HEAD returned HTTP {status}")
        if "bytes" not in headers.get("accept-ranges", "").lower():
            raise RuntimeError("Server does not advertise Accept-Ranges: bytes")
        total_zip_size = int(headers.get("content-length", "0"))
        if total_zip_size <= 22:
            raise RuntimeError(f"Invalid Content-Length: {total_zip_size}")

        remote = _RemoteRangeFile(pool, total_zip_size)
        with zipfile.ZipFile(remote, "r") as zf:
            infos = {
                os.path.basename(info.filename): info
                for info in zf.infolist()
                if not info.is_dir() and os.path.basename(info.filename)
            }

        requested_crates = list(crates)
        per_crate_entries = [f"{c}.tar.zst" for c in requested_crates]
        if requested_crates and all(name in infos for name in per_crate_entries):
            mode = "v2"
            targets: List[Tuple[str, zipfile.ZipInfo, Optional[List[str]]]] = [
                (name, infos[name], None) for name in per_crate_entries
            ]
        elif "native.tar.zst" in infos:
            mode = "v1"
            targets = [("native.tar.zst", infos["native.tar.zst"], None)]
        else:
            raise RuntimeError(
                f"Seed archive missing expected entries (found {sorted(infos)[:5]})"
            )

        # Resolve ZIP local headers in parallel so we know exact data byte ranges.
        with concurrent.futures.ThreadPoolExecutor(
            max_workers=min(workers, len(targets))
        ) as ex:
            ranges = list(
                ex.map(lambda item: _resolve_entry_data_range(pool, item[1]), targets)
            )

        # Prepare target files and split every entry into chunks.
        file_handles: Dict[str, int] = {}
        file_paths: Dict[str, str] = {}
        file_remaining: Dict[str, int] = {}
        file_members: Dict[str, Optional[List[str]]] = {}
        tasks: List[Tuple[str, int, int, int]] = []
        total_bytes = 0

        for (name, _, members), (data_offset, data_size) in zip(targets, ranges):
            if "/" in name or "\\" in name or name in ("", ".", ".."):
                raise RuntimeError(f"Unsafe archive entry name: {name}")
            out_path = os.path.join(tmp_dir, name)
            fd = os.open(out_path, os.O_CREAT | os.O_TRUNC | os.O_RDWR, 0o600)
            os.ftruncate(fd, data_size)
            file_handles[name] = fd
            file_paths[name] = out_path
            file_members[name] = members
            total_bytes += data_size
            num_chunks = max(1, (data_size + chunk_size - 1) // chunk_size)
            file_remaining[name] = num_chunks
            for idx in range(num_chunks):
                rel_start = idx * chunk_size
                rel_end = min(data_size, rel_start + chunk_size) - 1
                tasks.append(
                    (name, data_offset + rel_start, data_offset + rel_end, rel_start)
                )

        # Start smaller files first so their extraction overlaps with larger downloads.
        tasks.sort(key=lambda t: file_remaining[t[0]])

        lock = threading.Lock()
        extract_procs: List[Tuple[str, subprocess.Popen, subprocess.Popen]] = []

        def fetch_chunk(task: Tuple[str, int, int, int]) -> None:
            name, abs_start, abs_end, rel_start = task
            data = pool.get_range(abs_start, abs_end)
            fd = file_handles[name]
            written = 0
            mv = memoryview(data)
            while written < len(data):
                n = os.pwrite(fd, mv[written:], rel_start + written)
                if n <= 0:
                    raise RuntimeError(f"pwrite failed for {name}")
                written += n
            start_extract_now = False
            with lock:
                file_remaining[name] -= 1
                if file_remaining[name] == 0:
                    os.close(fd)
                    del file_handles[name]
                    start_extract_now = True
            if start_extract_now:
                p1, p2 = _start_extract(
                    file_paths[name], dest_dir, file_members[name]
                )
                with lock:
                    extract_procs.append((name, p1, p2))

        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
                futures = [ex.submit(fetch_chunk, t) for t in tasks]
                for fut in concurrent.futures.as_completed(futures):
                    fut.result()
            t_dl = time.monotonic()

            for name, p1, p2 in extract_procs:
                rc2 = p2.wait()
                rc1 = p1.wait()
                if rc1 != 0 or rc2 != 0:
                    raise RuntimeError(
                        f"Extraction failed for {name} (zstd={rc1}, tar={rc2})"
                    )
            if mode == "v1" and requested_crates:
                keep = set(requested_crates)
                for entry in os.listdir(dest_dir):
                    if entry not in keep:
                        subprocess.run(
                            ["rm", "-rf", os.path.join(dest_dir, entry)], check=True
                        )
            t_done = time.monotonic()
        finally:
            for fd in list(file_handles.values()):
                try:
                    os.close(fd)
                except Exception:
                    pass
            for _, p1, p2 in extract_procs:
                for p in (p1, p2):
                    if p.poll() is None:
                        p.kill()
                        p.wait()

        return {
            "mode": mode,
            "bytes": total_bytes,
            "crates": len(requested_crates),
            "download_ms": int((t_dl - t0) * 1000),
            "extract_tail_ms": int((t_done - t_dl) * 1000),
            "total_ms": int((t_done - t0) * 1000),
        }
    finally:
        pool.close_all()


def main(argv: Sequence[str]) -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_dirty = sub.add_parser("dirty-crates")
    p_dirty.add_argument("--repo-root", default=".")
    p_dirty.add_argument("--crates", nargs="+", required=True)

    p_dl = sub.add_parser("download")
    p_dl.add_argument("--url", required=True)
    p_dl.add_argument("--dest", required=True)
    p_dl.add_argument("--tmp", required=True)
    p_dl.add_argument("--crates", nargs="*", default=[])
    p_dl.add_argument("--workers", type=int, default=16)
    p_dl.add_argument("--chunk-mb", type=int, default=16)

    args = parser.parse_args(argv)
    if args.cmd == "dirty-crates":
        changed = [line.strip() for line in sys.stdin if line.strip()]
        dirty = compute_dirty_crates(args.repo_root, changed, args.crates)
        for c in dirty:
            print(c)
        return 0

    if args.cmd == "download":
        stats = download_and_extract(
            url=args.url,
            dest_dir=args.dest,
            tmp_dir=args.tmp,
            crates=args.crates,
            workers=args.workers,
            chunk_mb=args.chunk_mb,
        )
        print(json.dumps(stats))
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
