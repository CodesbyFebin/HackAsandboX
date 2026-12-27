#!/usr/bin/env python3
"""Reproducible tracked-source ZIP. Never includes a working tree or credentials."""
import hashlib,io,json,pathlib,subprocess,sys,zipfile,runpy,stat

_verifier=runpy.run_path(str(pathlib.Path(__file__).with_name("verify-source-archive.py")))
safe_path=_verifier["safe_path"]
verify=_verifier["verify"]

def package(destination):
    root=pathlib.Path(__file__).resolve().parents[1]
    sha=subprocess.check_output(['git','rev-parse','HEAD'],cwd=root,text=True).strip()
    archive=subprocess.check_output(['git','archive','--format=zip',sha],cwd=root)
    output=pathlib.Path(destination).resolve();output.parent.mkdir(parents=True,exist_ok=True)
    files={};prefix='HackaSandbox-Sovereign-OS/'
    with zipfile.ZipFile(io.BytesIO(archive)) as source,zipfile.ZipFile(output,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=9) as target:
        for item in source.infolist():
            if item.is_dir():continue
            if not safe_path(item.filename) or stat.S_IFMT(item.external_attr >> 16) not in (0,stat.S_IFREG):
                raise ValueError('Unsafe, credential, or non-regular tracked source: '+item.filename)
            if item.filename in ('SOURCE-MANIFEST.json','SHA256SUMS'):
                raise ValueError('Reserved source archive metadata')
            data=source.read(item);files[item.filename]=hashlib.sha256(data).hexdigest()
            record=zipfile.ZipInfo(prefix+item.filename,(2026,1,1,0,0,0));record.external_attr=item.external_attr;record.compress_type=zipfile.ZIP_DEFLATED;target.writestr(record,data)
        manifest={'schema':'hackasandbox.source-distribution.v1','repository':'https://github.com/CodesbyFebin/HackAsandboX','commit':sha,'files':files,'excluded':'Git metadata, untracked files, dependency directories, runtime databases, generated secrets','limitations':'See sovereign/AUDIT.md and RELEASE.md. Model weights and live runtimes are not bundled.'}
        raw=(json.dumps(manifest,indent=2)+'\n').encode()
        record=zipfile.ZipInfo(prefix+'SOURCE-MANIFEST.json',(2026,1,1,0,0,0));record.compress_type=zipfile.ZIP_DEFLATED;target.writestr(record,raw)
        sums={**files,'SOURCE-MANIFEST.json':hashlib.sha256(raw).hexdigest()}
        checksums=''.join(f'{digest}  {name}\n' for name,digest in sorted(sums.items()))
        record=zipfile.ZipInfo(prefix+'SHA256SUMS',(2026,1,1,0,0,0));record.compress_type=zipfile.ZIP_DEFLATED;target.writestr(record,checksums)
    result=verify(output,expected_commit=sha)
    output.with_suffix(output.suffix+'.sha256').write_text(result['archive_sha256']+'  '+output.name+'\n')
    print(json.dumps(result))
if __name__=='__main__':package(sys.argv[1])
