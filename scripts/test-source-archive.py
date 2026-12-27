import hashlib,json,pathlib,runpy,tempfile,unittest,zipfile

verify=runpy.run_path(str(pathlib.Path(__file__).with_name("verify-source-archive.py")))["verify"]

class Archive(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path=pathlib.Path(self.temp.name)/"preview.zip"
        self.files={"README.md":b"preview"}
        self.commit="a"*40

    def make(self,extra=None,tamper=False):
        contents=dict(self.files)
        hashes={k:hashlib.sha256(v).hexdigest() for k,v in contents.items()}
        contents["SOURCE-MANIFEST.json"]=json.dumps({"schema":"hackasandbox.source-distribution.v1",
          "repository":"https://github.com/CodesbyFebin/HackAsandboX","commit":self.commit,"files":hashes}).encode()
        contents["SHA256SUMS"]="".join(f"{hashlib.sha256(v).hexdigest()}  {k}\n" for k,v in sorted(contents.items())).encode()
        if tamper: contents["README.md"]=b"changed"
        with zipfile.ZipFile(self.path,"w") as z:
            for k,v in contents.items():z.writestr("HackaSandbox-Sovereign-OS/"+k,v)
            if extra:z.writestr("HackaSandbox-Sovereign-OS/"+extra,b"test")

    def test_valid(self):
        self.make()
        result=verify(self.path,hashlib.sha256(self.path.read_bytes()).hexdigest(),self.commit)
        self.assertEqual(result["files"],1)
        self.assertTrue(result["external_archive_pin_matched"])
        self.assertFalse(result["trusted_signer_verified"])

    def test_tamper(self):
        self.make(tamper=True)
        with self.assertRaisesRegex(ValueError,"manifest"):verify(self.path)

    def test_wrong_external_pin(self):
        self.make()
        with self.assertRaisesRegex(ValueError,"external archive"):verify(self.path,"0"*64)

    def test_wrong_commit(self):
        self.make()
        with self.assertRaisesRegex(ValueError,"commit mismatch"):verify(self.path,expected_commit="b"*40)

    def test_unsafe_members(self):
        for name in ("../escape",".env","data.db","signer.pem","node_modules/module.js"):
            with self.subTest(name=name):
                self.make(extra=name)
                with self.assertRaisesRegex(ValueError,"unsafe"):verify(self.path)

    def test_case_collision(self):
        self.make(extra="readme.md")
        with self.assertRaisesRegex(ValueError,"colliding"):verify(self.path)

    def test_extra_member(self):
        self.make(extra="extra.txt")
        with self.assertRaisesRegex(ValueError,"manifest"):verify(self.path)

if __name__=="__main__":unittest.main()
