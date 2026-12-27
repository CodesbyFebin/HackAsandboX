import io
import os
import tarfile
import tempfile
import unittest
from pathlib import Path
from runtime_dependencies import pack,restore


class DependencyPayload(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        self.nm=self.root/"node_modules"
        self.nm.mkdir()
        (self.nm/"package").mkdir()
        (self.nm/"package/index.js").write_text("export default 1;")
        (self.nm/"alias").symlink_to("package")

    def test_reproducibility_and_symlink(self):
        a=self.root/"one.tar.gz"
        b=self.root/"two.tar.gz"
        pack(self.nm,a)
        pack(self.nm,b)
        self.assertEqual(a.read_bytes(),b.read_bytes())
        out=self.root/"fresh/node_modules"
        restore(a,out)
        self.assertEqual((out/"alias/index.js").read_text(),"export default 1;")

    def test_pack_rejects_external_link(self):
        (self.nm/"bad").symlink_to("../../outside")
        with self.assertRaises(ValueError):
            pack(self.nm,self.root/"bad.tar.gz")

    def test_restore_rejects_external_link(self):
        a=self.root/"bad.tar.gz"
        with tarfile.open(a,"w:gz") as z:
            d=tarfile.TarInfo("node_modules")
            d.type=tarfile.DIRTYPE
            z.addfile(d)
            l=tarfile.TarInfo("node_modules/bad")
            l.type=tarfile.SYMTYPE
            l.linkname="../../outside"
            z.addfile(l)
        with self.assertRaises(ValueError):
            restore(a,self.root/"fresh/node_modules")

    def test_restore_rejects_member_below_symlink(self):
        a=self.root/"bad.tar.gz"
        with tarfile.open(a,"w:gz") as z:
            d=tarfile.TarInfo("node_modules")
            d.type=tarfile.DIRTYPE
            z.addfile(d)
            l=tarfile.TarInfo("node_modules/alias")
            l.type=tarfile.SYMTYPE
            l.linkname="target"
            z.addfile(l)
            f=tarfile.TarInfo("node_modules/alias/file")
            f.size=1
            z.addfile(f,io.BytesIO(b"x"))
        with self.assertRaises(ValueError):
            restore(a,self.root/"fresh/node_modules")

if __name__=="__main__":
    unittest.main()
