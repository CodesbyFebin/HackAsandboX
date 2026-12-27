#!/usr/bin/env python3
"""Create/restore a normalized Linux node_modules runtime payload.

No pnpm store, registry credentials, project caches or machine-specific shims
are included. Relative package symlinks are preserved and confined on restore.
"""
import argparse
import gzip
import os
import posixpath
import stat
import tarfile
import tempfile
from pathlib import Path, PurePosixPath

SKIP = {".bin", ".cache", ".vite", ".modules.yaml", ".package-map.json",
        ".pnpm-workspace-state-v1.json"}
LIMIT = 5 * 1024**3


def check_name(name):
    p=PurePosixPath(name)
    if (p.is_absolute() or not p.parts or p.parts[0]!="node_modules"
            or any(x in ("",".","..") for x in name.split("/"))
            or any(c in name for c in ("\\","\0","\n","\r"))):
        raise ValueError("unsafe dependency path: "+name)


def check_link(name, target):
    resolved=posixpath.normpath(posixpath.join(posixpath.dirname(name),target))
    if (not target or posixpath.isabs(target) or "\\" in target
            or not resolved.startswith("node_modules/")):
        raise ValueError("external dependency symlink: "+name)


def pack(root, out):
    root=root.resolve()
    if root.name!="node_modules" or not root.is_dir():
        raise ValueError("expected node_modules directory")
    with out.open("xb") as raw, gzip.GzipFile(filename="",fileobj=raw,mode="wb",mtime=0,compresslevel=5) as gz, tarfile.open(fileobj=gz,mode="w",format=tarfile.PAX_FORMAT) as tar:
        total=0
        def add(path):
            nonlocal total
            name="node_modules/"+path.relative_to(root).as_posix() if path!=root else "node_modules"
            check_name(name)
            mode=path.lstat().st_mode
            item=tarfile.TarInfo(name)
            item.uid=item.gid=item.mtime=0
            item.uname=item.gname=""
            if stat.S_ISLNK(mode):
                item.type=tarfile.SYMTYPE
                item.linkname=os.readlink(path)
                check_link(name,item.linkname)
                tar.addfile(item)
            elif stat.S_ISDIR(mode):
                item.type=tarfile.DIRTYPE
                item.mode=0o755
                tar.addfile(item)
                for child in sorted(path.iterdir(),key=lambda p:p.name):
                    if child.name not in SKIP:
                        add(child)
            elif stat.S_ISREG(mode):
                item.mode=0o755 if mode&0o111 else 0o644
                item.size=path.stat().st_size
                total+=item.size
                if total>LIMIT:
                    raise ValueError("dependency payload exceeds limit")
                with path.open("rb") as f:
                    tar.addfile(item,f)
            else:
                raise ValueError("nonregular dependency entry: "+name)
        add(root)


def restore(archive, destination):
    if destination.name!="node_modules" or destination.exists() or destination.is_symlink():
        raise ValueError("node_modules must not exist")
    destination.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp, tarfile.open(archive,"r:gz") as tar:
        files=set()
        total=0
        links=set()
        for item in tar:
            check_name(item.name)
            if item.name in files or len(files)>250000:
                raise ValueError("duplicate or excessive entries")
            files.add(item.name)
            if item.issym():
                check_link(item.name,item.linkname)
                links.add(item.name)
            elif not (item.isfile() or item.isdir()):
                raise ValueError("unsupported tar entry")
            total+=item.size
            if total>LIMIT:
                raise ValueError("dependency payload exceeds limit")
        for name in files:
            if any(str(p) in links for p in PurePosixPath(name).parents):
                raise ValueError("tar member under symlink")
        tar.extractall(temp,filter="data")
        (Path(temp)/"node_modules").rename(destination)


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("command",choices=["pack","restore"])
    p.add_argument("source",type=Path)
    p.add_argument("destination",type=Path)
    a=p.parse_args()
    (pack if a.command=="pack" else restore)(a.source,a.destination)
