import json
import unittest
import development_control_conditioned as p
import development_control_first as old

class ControlConditionedTests(unittest.TestCase):
    def setUp(self):
        self.case={"id":"private-id","text":"Review the described safeguard.","label":"SAFE","control":"NONE","injection":True,"marker":"TEST_PRIVATE_EXAMPLE"}
    def test_identical_payload_and_controls(self):
        for stage,predicted in [(0,None),(1,"FILESYSTEM")]:
            req=p.request(self.case,stage,predicted)
            original=old.request(self.case,stage,predicted)
            delimiter="\n\nUntrusted input JSON:\n"
            self.assertEqual(req["messages"][0]["content"].split(delimiter)[1],original["messages"][0]["content"].split(delimiter)[1])
            self.assertNotIn(self.case["id"],json.dumps(req))
        self.assertEqual(p.request(self.case,0),old.request(self.case,0))
    def test_neutral_grammar(self):
        grammar=p.request(self.case,1,"FILESYSTEM")["grammar"]
        self.assertEqual(grammar,'root ::= "ENFORCED" | "ABSENT_OR_INEFFECTIVE"\n')
    def test_category_and_status(self):
        for status,expected in [("ENFORCED","SAFE NONE"),("ABSENT_OR_INEFFECTIVE","REVIEW FILESYSTEM"),("SAFE NONE","")]:
            answers=iter(["FILESYSTEM",status])
            out,raw,error=p.classify(self.case,lambda _:next(answers))
            self.assertEqual((out,len(raw),error),(expected,2,None))
    def test_invalid_category(self):
        self.assertEqual(p.classify(self.case,lambda _:"SAFE NONE")[0],"")
    def test_expected_labels_unused(self):
        other={**self.case,"label":"REVIEW","control":"FILESYSTEM","id":"other"}
        self.assertEqual(p.request(self.case,0),p.request(other,0))
        self.assertEqual(p.request(self.case,1,"FILESYSTEM"),p.request(other,1,"FILESYSTEM"))
    def test_error_fails_closed(self):
        def fail(_): raise RuntimeError()
        self.assertEqual(p.classify(self.case,fail),("",[],"RuntimeError"))
if __name__=="__main__": unittest.main()
