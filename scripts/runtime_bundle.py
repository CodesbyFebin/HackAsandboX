#!/usr/bin/env python3
"""Deterministic, exact-commit offline-runtime candidate ZIP; no release authority.

Build inputs: clean Git tree, built frontend, and platform-specific runtime
dependencies. Contents are integrity checked, not independently signed here.
"""
import argparse
import hashlib
import json
import os
import platform
import re
import shutil
import stat
import subprocess
import tempfile
import zipfile
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
FIXED = (1980, 1, 1, 0, 0, 0)
MAX_ENTRIES = 20000
MAX_TOTAL = 8 * 1024**3
MANIFEST = "RUNTIME-MANIFEST.json"
SUMS = "SHA256SUMS"
HEX = re.compile(r"[0-9a-f]{64}\Z")
RESERVED = {MANIFEST, SUMS}


def digest_stream(fh):
    h = hashlib.sha256()
    for chunk in iter(lambda: fh.read(1024 * 1024), b""):
        h.update(chunk)
    return h.hexdigest()


def digest(path):
    with path.open("rb") as fh:
        return digest_stream(fh)


def safe(name):
    parts = name.split("/")
    return (bool(name) and not name.startswith("/") and "\\" not in name
            and not any(c in name for c in ("\x00", "\n", "\r", ":"))
            and not any(p in ("", ".", "..") or p.endswith((".", " ")) for p in parts))


def clean_source(root):
    def git(*args):
        return subprocess.check_output(["git", "-C", str(root), *args])
    if git("status", "--porcelain", "--untracked-files=no"):
        raise ValueError("tracked checkout is dirty")
    sha = git("rev-parse", "HEAD").decode().strip()
    tracked = git("ls-files", "-z").decode().split("\0")
    out = {}
    for name in filter(None, tracked):
        path = root / name
        parts = PurePosixPath(name).parts
        leaf = parts[-1].lower()
        if (not safe(name) or name in RESERVED or name.startswith("runtime/")
                or any(p in (".git", "node_modules", ".venv", "__pycache__", ".wrangler") for p in parts)
                or (leaf.startswith((".env", ".dev.vars")) and leaf not in (".env.example", ".env.template", ".env.sample"))
                or leaf.endswith((".db", ".sqlite", ".sqlite3", ".db-wal", ".db-shm", ".key", ".pem", ".p12", ".pfx"))
                or path.is_symlink() or not path.is_file()):
            raise ValueError("unsafe tracked source: " + name)
        out[name] = path
    return sha, out


def collect_tree(directory, prefix):
    if not directory.is_dir() or directory.is_symlink():
        raise ValueError("missing payload directory: " + str(directory))
    result = {}
    for path in sorted(directory.rglob("*")):
        name = prefix + "/" + path.relative_to(directory).as_posix()
        if path.is_symlink() or not safe(name):
            raise ValueError("unsafe payload: " + name)
        if path.is_file():
            result[name] = path
        elif not path.is_dir():
            raise ValueError("nonregular payload: " + name)
    if not result:
        raise ValueError("empty payload: " + prefix)
    return result


def write_zip(archive, entries, prepare):
    names = sorted(entries)
    if len(names) + 2 > MAX_ENTRIES or len({x.casefold() for x in names}) != len(names):
        raise ValueError("entry limit or collision")
    if sum(p.stat().st_size for p in entries.values()) > MAX_TOTAL:
        raise ValueError("payload too large")
    hashes = {}
    archive.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for name in names:
            path = entries[name]
            info = zipfile.ZipInfo(name, FIXED)
            info.create_system = 3
            info.external_attr = (stat.S_IFREG | (0o755 if path.stat().st_mode & 0o111 else 0o644)) << 16
            info.compress_type = zipfile.ZIP_STORED if name.endswith((".tar.gz", ".whl", ".zip")) else zipfile.ZIP_DEFLATED
            h = hashlib.sha256()
            with path.open("rb") as source, z.open(info, "w", force_zip64=True) as target:
                for chunk in iter(lambda: source.read(1024 * 1024), b""):
                    h.update(chunk)
                    target.write(chunk)
            hashes[name] = h.hexdigest()
        manifest = (json.dumps({**prepare, "files": hashes}, sort_keys=True, indent=2) + "\n").encode()
        hashes[MANIFEST] = hashlib.sha256(manifest).hexdigest()
        for name, data in [(MANIFEST,manifest),(SUMS,"".join(f"{h}  {p}\n" for p,h in sorted(hashes.items())).encode())]:
            info = zipfile.ZipInfo(name,FIXED)
            info.create_system = 3
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            z.writestr(info,data)
    sha = digest(archive)
    archive.with_suffix(archive.suffix + ".sha256").write_text(f"{sha}  {archive.name}\n")
    return sha


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON member")
        result[key] = value
    return result


def verify(archive, expected=None, commit=None, destination=None):
    if expected is not None and (not HEX.fullmatch(expected) or digest(archive) != expected):
        raise ValueError("external archive digest mismatch")
    if destination is not None and (expected is None or destination.exists()):
        raise ValueError("extraction requires a pinned hash and nonexistent destination")
    with zipfile.ZipFile(archive) as z:
        infos = z.infolist()
        if not (2 < len(infos) <= MAX_ENTRIES) or sum(i.file_size for i in infos) > MAX_TOTAL:
            raise ValueError("archive limits exceeded")
        names = set()
        folded = set()
        for i in infos:
            if (not safe(i.filename) or i.filename != i.orig_filename or i.filename in names
                    or i.filename.casefold() in folded or i.is_dir()
                    or stat.S_IFMT(i.external_attr >> 16) != stat.S_IFREG):
                raise ValueError("unsafe/archive collision: " + i.filename)
            names.add(i.filename)
            folded.add(i.filename.casefold())
        for n in folded:
            parts = n.split("/")
            if any("/".join(parts[:i]) in folded for i in range(1,len(parts))):
                raise ValueError("file/directory collision")
        if not RESERVED <= names or any(z.getinfo(k).file_size > 8*1024*1024 for k in RESERVED):
            raise ValueError("missing or oversized manifest")
        manifest = json.loads(z.read(MANIFEST),object_pairs_hook=unique)
        if (manifest.get("schema") != "offline-runtime-candidate.v1" or
                not re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}",manifest.get("commit","")) or
                (commit is not None and commit != manifest["commit"])):
            raise ValueError("manifest or commit mismatch")
        files = manifest["files"]
        if set(files) != names - RESERVED or any(not HEX.fullmatch(h) for h in files.values()):
            raise ValueError("manifest inventory mismatch")
        hashes = {**files,MANIFEST:hashlib.sha256(z.read(MANIFEST)).hexdigest()}
        sums = "".join(f"{h}  {p}\n" for p,h in sorted(hashes.items())).encode()
        if z.read(SUMS) != sums:
            raise ValueError("checksum inventory mismatch")
        for name, wanted in files.items():
            with z.open(name) as fh:
                if digest_stream(fh) != wanted:
                    raise ValueError("file digest mismatch: " + name)
        if destination:
            destination.parent.mkdir(parents=True,exist_ok=True)
            with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
                staging = Path(temp)/"extracted"
                staging.mkdir()
                for i in infos:
                    target=staging/i.filename
                    target.parent.mkdir(parents=True,exist_ok=True)
                    with z.open(i) as src,target.open("xb") as dst:
                        shutil.copyfileobj(src,dst,1024*1024)
                    target.chmod(0o755 if (i.external_attr>>16)&0o111 else 0o644)
                if destination.exists():
                    raise ValueError("destination appeared")
                staging.rename(destination)
    return {"commit":manifest["commit"],"files":len(files),"kind":manifest["kind"],
            "archive_sha256":digest(archive),"trust":"integrity; signer identity requires separate attestation"}


def build(kind, archive, payload):
    sha, entries=clean_source(ROOT)
    if kind == "bugython":
        entries.update(collect_tree(ROOT/"apps/web/dist","apps/web/dist"))
        wheels=collect_tree(payload,"runtime/wheelhouse")
        if any(not k.endswith(".whl") for k in wheels):
            raise ValueError("only wheels are allowed")
        entries.update(wheels)
        prereq="Linux x86_64, CPython 3.12 with venv/pip; PostgreSQL service optional"
    elif kind == "hackasandbox":
        entries.update(collect_tree(ROOT/"_site","_site"))
        if not payload.is_file() or payload.is_symlink() or payload.name != "node_modules.tar.gz":
            raise ValueError("node_modules.tar.gz required")
        entries["runtime/node_modules.tar.gz"]=payload
        prereq="Linux x86_64, Node.js 24 and Python 3.12; no registry access required for startup"
    else:
        raise ValueError("unknown package kind")
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise ValueError("only Linux x86_64 is supported by this candidate")
    generated={"schema":"offline-runtime-candidate.v1","kind":kind,"commit":sha,
               "platform":"linux-x86_64","prerequisites":prereq,
               "qualification":"candidate; not release approval; source SBOM is not installed OS inventory"}
    hash_=write_zip(archive,entries,generated)
    print(json.dumps(verify(archive,hash_,sha)))


if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest="command",required=True)
    p=sub.add_parser("build")
    p.add_argument("kind",choices=["bugython","hackasandbox"])
    p.add_argument("archive",type=Path)
    p.add_argument("payload",type=Path)
    p=sub.add_parser("verify")
    p.add_argument("archive",type=Path)
    p.add_argument("--sha256")
    p.add_argument("--commit")
    p.add_argument("--extract",type=Path)
    args=parser.parse_args()
    if args.command=="build":
        build(args.kind,args.archive.resolve(),args.payload.resolve())
    else:
        print(json.dumps(verify(args.archive,args.sha256,args.commit,args.extract)))
