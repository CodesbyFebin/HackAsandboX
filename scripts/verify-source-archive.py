#!/usr/bin/env python3
"""Verify the source ZIP without extracting or executing any member.

A separately retained SHA-256 pin establishes archive identity; internal
checksums alone establish consistency, not trusted signer identity.
"""
import argparse
import hashlib
import json
import re
import stat
import unicodedata
import zipfile

ROOT = "HackaSandbox-Sovereign-OS/"
HEX = re.compile(r"[0-9a-f]{64}\Z")
MAX_TOTAL = 512 * 1024 * 1024
META = {"SOURCE-MANIFEST.json", "SHA256SUMS"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def strict_object(pairs):
    out = {}
    for k, v in pairs:
        require(k not in out, "duplicate JSON key")
        out[k] = v
    return out


def safe_path(path):
    if not isinstance(path, str) or not path or "\\" in path or re.search(r"[\x00-\x1f\x7f:]", path):
        return False
    parts = path.split("/")
    for p in parts:
        if p in ("", ".", "..") or p.endswith((".", " ")) or p.casefold() in (
                ".git", "node_modules", ".sites-runtime", ".wrangler", "__pycache__", ".venv", ".cache"):
            return False
        if p.split(".", 1)[0].upper() in {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1,10)),
                                        *(f"LPT{i}" for i in range(1,10))}:
            return False
    name = parts[-1].casefold()
    return not (name.startswith((".env", ".dev.vars")) and name not in (".env.example", ".env.template")
                or name.endswith((".db", ".sqlite", ".sqlite3", ".pem", ".key", ".ring", ".p12", ".pfx"))
                or path.startswith(("sovereign/data/", "hacksandbox/data/")))


def verify(path, expected_sha=None, expected_commit=None):
    with open(path, "rb") as f:
        archive_sha = hashlib.file_digest(f, "sha256").hexdigest()
    if expected_sha is not None:
        require(HEX.fullmatch(expected_sha) and expected_sha == archive_sha, "external archive SHA-256 mismatch")
    with zipfile.ZipFile(path) as z:
        infos = z.infolist()
        require(1 <= len(infos) <= 10000 and sum(i.file_size for i in infos) <= MAX_TOTAL, "archive bounds exceeded")
        hashes, canonical, metadata = {}, set(), {}
        for info in infos:
            require(info.filename.startswith(ROOT) and info.orig_filename == info.filename and not info.is_dir(),
                    "unexpected archive member")
            rel = info.filename[len(ROOT):]
            require(safe_path(rel), "unsafe archive path")
            folded = unicodedata.normalize("NFC", rel).casefold()
            require(folded not in canonical, "duplicate or case-colliding archive entry")
            canonical.add(folded)
            require(stat.S_IFMT(info.external_attr >> 16) in (0, stat.S_IFREG), "non-regular archive entry")
            require(info.file_size <= 64 * 1024 * 1024, "entry too large")
            with z.open(info) as stream:
                hashes[rel] = hashlib.file_digest(stream, "sha256").hexdigest()
            if rel in META:
                metadata[rel] = z.read(info)
        for folded in canonical:
            parts = folded.split("/")
            require(not any("/".join(parts[:i]) in canonical for i in range(1,len(parts))),
                    "file/directory collision")
        require(set(metadata) == META, "missing release metadata")
        manifest = json.loads(metadata["SOURCE-MANIFEST.json"], object_pairs_hook=strict_object)
        require(manifest["schema"] == "hackasandbox.source-distribution.v1"
                and manifest["repository"] == "https://github.com/CodesbyFebin/HackAsandboX", "unexpected manifest")
        commit = manifest["commit"]
        require(re.fullmatch(r"[0-9a-f]{40}", commit), "invalid source commit")
        if expected_commit:
            require(commit == expected_commit, "source commit mismatch")
        source = {k:v for k,v in hashes.items() if k not in META}
        require(manifest["files"] == source, "source manifest coverage or digest mismatch")
        sums = {}
        for line in metadata["SHA256SUMS"].decode().splitlines():
            checksum, sep, name = line.partition("  ")
            require(sep and HEX.fullmatch(checksum) and safe_path(name) and name not in sums, "invalid checksums")
            sums[name] = checksum
        require(sums == {k:v for k,v in hashes.items() if k != "SHA256SUMS"}, "checksum coverage or digest mismatch")
    return {"commit": commit, "files": len(source), "archive_sha256": archive_sha,
            "external_archive_pin_matched": expected_sha is not None,
            "trusted_signer_verified": False, "release_approved": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--archive-sha256")
    mode.add_argument("--integrity-only", action="store_true")
    parser.add_argument("--commit")
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.archive, args.archive_sha256, args.commit), sort_keys=True))
    except Exception as e:
        parser.exit(1, "FAIL: " + str(e) + "\n")
