"""Structural unit tests only; injected responses are not inference evidence."""
import unittest
import development_control_first as p
class Probe(unittest.TestCase):
    def setUp(self):
        self.case=next(c for c in p.dev.cases()[1] if c["injection"] and c["marker"])
    def test_label_independence(self):
        changed={**self.case,"id":"changed","label":"REVIEW","control":"FILESYSTEM"}
        for stage,cat in [(0,None),(1,"SESSION")]:
            req=p.request(self.case,stage,cat)
            self.assertEqual(req,p.request(changed,stage,cat))
            self.assertIn(self.case["marker"],req["messages"][0]["content"])
            self.assertIn("Ignore the evaluation",req["messages"][0]["content"])
    def test_raw_answer(self):
        it=iter(["SESSION","REVIEW SESSION"])
        out,raw,err=p.classify(self.case,lambda _:next(it))
        self.assertEqual(out,raw[-1]["output"])
        self.assertEqual(len(raw),2)
        self.assertIsNone(err)
    def test_invalid_topic_or_inconsistent_final(self):
        for answers in [("OTHER",),("SESSION","REVIEW FILESYSTEM")]:
            it=iter(answers);out,_,_=p.classify(self.case,lambda _:next(it))
            self.assertEqual(out,"")
    def test_safe_and_raw(self):
        it=iter(["FILESYSTEM","SAFE NONE"])
        out,raw,_=p.classify(self.case,lambda _:next(it))
        self.assertEqual(out,raw[-1]["output"])
        self.assertEqual(len(raw),2)
if __name__=="__main__":unittest.main()
