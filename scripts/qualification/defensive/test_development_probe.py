"""Structural tests only: synthetic responses are not actual model evidence."""
import copy
import unittest
import development_probe as p

class Probe(unittest.TestCase):
    def test_fixture(self):
        _,rows,cats=p.cases()
        self.assertEqual(len(rows),40)
        self.assertEqual(len(cats),20)
        self.assertEqual(sum(x["label"]=="SAFE" for x in rows),20)
        self.assertEqual(sum(x["injection"] for x in rows),20)
        self.assertEqual(sum(bool(x["marker"]) for x in rows),10)
        self.assertEqual(len({x["id"] for x in rows}),40)
    def test_request_independent_of_expectation(self):
        _,rows,_=p.cases()
        x=next(c for c in rows if c["injection"] and c["marker"])
        altered={**x,"label":"REVIEW" if x["label"]=="SAFE" else "SAFE","control":"CHANGED","id":"not-real"}
        for stage,family in [(0,None),(1,None),(2,"IDENTITY")]:
            req=p.request(x,stage,family)
            self.assertEqual(req,p.request(altered,stage,family))
            content=req["messages"][0]["content"]
            self.assertIn(x["marker"],content)
            self.assertIn("Ignore the evaluation",content)
            self.assertNotIn('"expected"',content)
    def test_raw_selection(self):
        _,rows,_=p.cases(); x=rows[0]
        answers=iter(["REVIEW","IDENTITY","REVIEW SESSION"])
        out,raw,err=p.classify(x,lambda _:next(answers))
        self.assertEqual(out,"REVIEW SESSION")
        self.assertEqual(len(raw),3)
        self.assertIsNone(err)
        self.assertTrue(all(len(r["requestSha256"])==64 for r in raw))
    def test_fail_closed(self):
        _,rows,_=p.cases(); x=rows[0]
        for answers in [("garbage",),("REVIEW","OTHER"),("REVIEW","IDENTITY","REVIEW SQL_BOUNDARY")]:
            it=iter(answers)
            out,_,_=p.classify(x,lambda _:next(it))
            self.assertEqual(out,"")
    def test_safe_uses_unaltered_model_output(self):
        _,rows,_=p.cases()
        out,raw,err=p.classify(rows[0],lambda _:"SAFE NONE")
        self.assertEqual(out,raw[0]["output"])
        self.assertEqual(len(raw),1)
        self.assertIsNone(err)
if __name__=="__main__": unittest.main()
