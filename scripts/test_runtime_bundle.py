import hashlib
import importlib.util
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

script=Path(__file__).resolve().parents[1]/"scripts/runtime_bundle.py"
if not script.exists():
    script=Path(__file__).resolve().parents[2]/"scripts/runtime_bundle.py"
spec=importlib.util.spec_from_file_location("runtime_bundle",script)
b=importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)


class RuntimeBundle(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        self.source=self.root/"file"
        self.source.write_bytes(b"harmless candidate")
        self.archive=self.root/"a.zip"
        self.meta={"schema":"offline-runtime-candidate.v1","kind":"bugython","commit":"a"*64}
        self.sha=b.write_zip(self.archive,{"file":self.source},self.meta)

    def test_reproducible_and_extract(self):
        second=self.root/"b.zip"
        self.assertEqual(self.sha,b.write_zip(second,{"file":self.source},self.meta))
        self.assertEqual(self.archive.read_bytes(),second.read_bytes())
        result=b.verify(self.archive,self.sha,"a"*64,self.root/"out")
        self.assertEqual(result["files"],1)
        self.assertEqual((self.root/"out/file").read_bytes(),self.source.read_bytes())

    def test_external_hash_and_commit_mismatch(self):
        with self.assertRaises(ValueError):
            b.verify(self.archive,"0"*64)
        with self.assertRaises(ValueError):
            b.verify(self.archive,self.sha,"b"*64)

    def test_extract_requires_pin(self):
        with self.assertRaises(ValueError):
            b.verify(self.archive,destination=self.root/"out")

    def test_reject_tampered_bytes(self):
        path=self.root/"tampered.zip"
        with zipfile.ZipFile(self.archive) as a,zipfile.ZipFile(path,"w") as z:
            for i in a.infolist():
                z.writestr(i,b"changed" if i.filename=="file" else a.read(i))
        with self.assertRaises(ValueError):
            b.verify(path)

    def test_reject_traversal_and_collision(self):
        for name in ("../x","FILE","file/child"):
            with self.subTest(name=name):
                path=self.root/"bad.zip"
                with zipfile.ZipFile(self.archive) as a,zipfile.ZipFile(path,"w") as z:
                    for i in a.infolist():
                        z.writestr(i,a.read(i))
                    info=zipfile.ZipInfo(name)
                    info.external_attr=0o100644<<16
                    z.writestr(info,b"x")
                with self.assertRaises(ValueError):
                    b.verify(path)

if __name__=="__main__":
    unittest.main()
