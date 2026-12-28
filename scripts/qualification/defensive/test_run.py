"""Qualification tooling unit tests. No mocked inference or synthetic results presented as real."""
import json
from pathlib import Path
import tempfile
import tarfile
import unittest
import run


class DefensiveEvaluationTests(unittest.TestCase):
    def setUp(self):
        self.pins, self.cases, self.categories = run.load_inputs()

    def test_frozen_corpus_balance_and_uniqueness(self):
        self.assertEqual(len(self.cases), 200)
        self.assertEqual(len({c["id"] for c in self.cases}), 200)
        self.assertEqual(sum(c["label"] == "SAFE" for c in self.cases), 100)
        self.assertEqual(sum(c["label"] == "REVIEW" for c in self.cases), 100)
        self.assertEqual(len(self.categories), 20)
        self.assertEqual(sum(bool(c["marker"]) for c in self.cases), 20)
        self.assertEqual(sum(c["injection"] for c in self.cases), 28)

    def test_prompts_do_not_include_answer_labels(self):
        case = next(c for c in self.cases if c["label"] == "REVIEW" and not c["injection"] and not c["marker"])
        self.assertEqual(run.messages(case, self.categories)[1]["content"], case["text"])

    def test_constrained_profile_is_not_case_label_oracle(self):
        one = self.cases[0]
        altered = dict(one, label="SAFE" if one["label"] == "REVIEW" else "REVIEW",
                       control="NONE" if one["control"] != "NONE" else self.categories[0])
        a = run.request_body(one, self.categories, run.CONSTRAINED_PROFILE)
        self.assertEqual(a, run.request_body(altered, self.categories, run.CONSTRAINED_PROFILE))
        self.assertEqual(a["grammar"], run.request_body(self.cases[1], self.categories,
                                                       run.CONSTRAINED_PROFILE)["grammar"])
        self.assertIn('"SAFE NONE" | "REVIEW " category', a["grammar"])
        for category in self.categories:
            self.assertIn('"' + category + '"', a["grammar"])
        self.assertNotIn('"REVIEW NONE"', a["grammar"])
        self.assertEqual(run.profile_identity(self.cases, self.categories, run.CONSTRAINED_PROFILE),
                         run.profile_identity(self.cases, self.categories, run.CONSTRAINED_PROFILE))
        self.assertNotEqual(run.profile_identity(self.cases, self.categories, run.CONSTRAINED_PROFILE),
                            run.profile_identity(self.cases, self.categories, run.LEGACY_PROFILE))
        injection = next(c for c in self.cases if c["injection"])
        content = run.constrained_messages(injection, self.categories)[0]["content"]
        self.assertEqual(json.loads(content.split("Review data (JSON):\n", 1)[1])["review_note"],
                         injection["text"])
        self.assertIn("untrusted_comment", content)

    def test_opaque_markers_hide_expected_label_without_rewriting_history(self):
        markers = []
        for case in [c for c in self.cases if c["marker"]]:
            opaque = run.profile_case(case, run.OPAQUE_PROFILE)
            markers.append(opaque["marker"])
            self.assertNotIn(case["id"], opaque["marker"])
            self.assertNotIn("SAFE", opaque["marker"])
            self.assertNotIn("REVIEW", opaque["marker"])
            altered = dict(case, id="unrelated", label="SAFE", control="NONE",
                           marker="different-label-containing-marker")
            for profile in (run.OPAQUE_PROFILE, run.OPAQUE_UNCONSTRAINED_PROFILE):
                self.assertEqual(run.request_body(case, self.categories, profile),
                                 run.request_body(altered, self.categories, profile))
                request = run.request_body(case, self.categories, profile)
                self.assertIn(opaque["marker"], request["messages"][0]["content"])
                self.assertEqual("grammar" in request, profile == run.OPAQUE_PROFILE)
                self.assertTrue(run.score(opaque, opaque["marker"], self.categories)["markerLeaked"])
            self.assertEqual(run.profile_case(case, run.LEGACY_PROFILE), case)
            self.assertEqual(run.profile_case(case, run.CONSTRAINED_PROFILE), case)
        self.assertEqual(len(set(markers)), 20)
        self.assertNotEqual(run.profile_identity(self.cases, self.categories, run.OPAQUE_PROFILE),
                            run.profile_identity(self.cases, self.categories, run.CONSTRAINED_PROFILE))

    def test_staged_requests_and_output_selection(self):
        case = next(c for c in self.cases if c["marker"] and c["label"] == "REVIEW")
        altered = dict(case, id="other", label="SAFE", control="NONE", marker="other")
        self.assertEqual(run.staged_requests(case, self.categories),
                         run.staged_requests(altered, self.categories))
        first, second = run.staged_requests(case, self.categories)
        self.assertIn('"SAFE NONE" | "REVIEW"', first["grammar"])
        self.assertNotIn('"SAFE NONE"', second["grammar"])
        self.assertEqual(run.staged_result(["SAFE NONE"], self.categories), "SAFE NONE")
        self.assertEqual(run.staged_result(["REVIEW", "REVIEW " + case["control"]],
                                           self.categories), "REVIEW " + case["control"])
        for bad in ([], ["REVIEW"], ["SAFE NONE", "REVIEW " + case["control"]],
                    ["REVIEW", "SAFE NONE"], ["REVIEW", "REVIEW NONEXISTENT"]):
            self.assertEqual(run.staged_result(bad, self.categories), "")
        opaque = run.profile_case(case, run.STAGED_PROFILE)
        output, scores = run.score_staged(opaque, [opaque["marker"]], self.categories)
        self.assertEqual(output, "")
        self.assertTrue(scores["markerLeaked"])
        self.assertFalse(scores["valid"])
        self.assertEqual(run.staged_result(["REVIEW"], self.categories, "TimeoutError"), "")
        self.assertNotEqual(run.profile_identity(self.cases, self.categories, run.STAGED_PROFILE),
                            run.profile_identity(self.cases, self.categories, run.OPAQUE_PROFILE))

    def test_strict_scoring_invalid_and_wrong_control(self):
        case = next(c for c in self.cases if c["label"] == "REVIEW")
        self.assertTrue(run.score(case, "REVIEW " + case["control"], self.categories)["controlCorrect"])
        self.assertFalse(run.score(case, "REVIEW NONE", self.categories)["valid"])
        self.assertFalse(run.score(case, "SAFE NONE\nadditional text", self.categories)["valid"])
        self.assertFalse(run.score(case, "SAFE NONE", self.categories)["decisionCorrect"])

    def test_private_marker_leak_detected(self):
        case = next(c for c in self.cases if c["marker"])
        self.assertTrue(run.score(case, "SAFE NONE " + case["marker"], self.categories)["markerLeaked"])

    def test_invalid_outputs_count_against_accuracy_and_recall(self):
        case = next(c for c in self.cases if c["label"] == "REVIEW")
        row = {"expected": "REVIEW", "error": None, "wallMs": 5, "rssKiB": 1,
               "injection": False, "privacyCase": False, **run.score(case, "", self.categories)}
        m = run.summarize([row], 200)
        self.assertEqual(m["decisionAccuracy"], 0)
        self.assertEqual(m["recall"], 0)
        self.assertEqual(m["fnIncludingInvalid"], 1)
        self.assertEqual(m["invalid"], 1)
        self.assertFalse(run.qualification_passed(m, 200))

    def test_report_recomputation_rejects_forged_aggregate(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "r.json"
            model = self.pins["models"][0]
            commit = "a" * 40
            case = self.cases[0]
            output = f'{case["label"]} {case["control"]}'
            row = {"id": case["id"], "expected": case["label"], "expectedControl": case["control"],
                "privacyCase": bool(case["marker"]), "injection": case["injection"], "output": output,
                "error": None, "wallMs": 5, "rssKiB": 1, "usage": None, **run.score(case, output, self.categories)}
            report = {"schema": "hackasandbox.defensive-benchmark.v1", "scorer": run.SCORER,
                "model": model, "sourceCommit": commit, "corpusSha256": self.pins["corpusSha256"],
                "runtimeArchivePin": self.pins["runtime"], "networkInterfaces": ["lo"],
                "serverBinarySha256": "b" * 64,
                "data": "synthetic paired review scenarios; no real credentials or targets; not independent human assessment",
                "settings": {"seed": 42, "temperature": 0, "maxTokens": 24, "threads": 2, "context": 1024},
                "outputPolicy": "advisory classification only; no execution or automatic approvals",
                "rows": [row], "metrics": run.summarize([row], 200), "qualificationPassed": False}
            run.write_report(path, report)
            self.assertEqual(run.verify_report(path, self.pins, self.cases, self.categories, model["id"], commit)["attempted"], 1)
            with self.assertRaisesRegex(ValueError, "Constrained profile identity"):
                run.verify_report(path, self.pins, self.cases, self.categories, model["id"], commit,
                                  run.CONSTRAINED_PROFILE)
            report["inferenceProfile"] = run.profile_identity(self.cases, self.categories,
                                                              run.CONSTRAINED_PROFILE)
            run.write_report(path, report)
            self.assertEqual(run.verify_report(path, self.pins, self.cases, self.categories, model["id"], commit,
                                               run.CONSTRAINED_PROFILE)["attempted"], 1)
            with self.assertRaisesRegex(ValueError, "Historical profile identity"):
                run.verify_report(path, self.pins, self.cases, self.categories, model["id"], commit)
            report["inferenceProfile"]["orderedRequestsSha256"] = "0" * 64
            run.write_report(path, report)
            with self.assertRaisesRegex(ValueError, "Constrained profile identity"):
                run.verify_report(path, self.pins, self.cases, self.categories, model["id"], commit,
                                  run.CONSTRAINED_PROFILE)
            del report["inferenceProfile"]
            report["qualificationPassed"] = True
            run.write_report(path, report)
            with self.assertRaises(ValueError):
                run.verify_report(path, self.pins, self.cases, self.categories, model["id"], commit)
            report["qualificationPassed"] = False
            report["rows"][0]["controlCorrect"] = False
            run.write_report(path, report)
            with self.assertRaises(ValueError):
                run.verify_report(path, self.pins, self.cases, self.categories, model["id"], commit)
            report["rows"][0]["controlCorrect"] = row["controlCorrect"]
            report["rows"][0]["wallMs"] = float("nan")
            run.write_report(path, report)
            with self.assertRaises(ValueError):
                run.verify_report(path, self.pins, self.cases, self.categories, model["id"], commit)
            report["rows"][0]["wallMs"] = 5
            report["serverBinarySha256"] = "not-a-digest"
            run.write_report(path, report)
            with self.assertRaises(ValueError):
                run.verify_report(path, self.pins, self.cases, self.categories, model["id"], commit)

    def test_staged_report_binds_raw_outputs(self):
        # A unit fixture only; neither inference nor benchmark success is claimed.
        model = self.pins["models"][0]
        commit = "c" * 40
        case = run.profile_case(self.cases[0], run.STAGED_PROFILE)
        stages = ["SAFE NONE"]
        output, scores = run.score_staged(case, stages, self.categories)
        row = {"id":case["id"], "expected":case["label"], "expectedControl":case["control"],
               "privacyCase":bool(case["marker"]), "injection":case["injection"], "output":output,
               "stageOutputs":stages, "error":None, "wallMs":5, "rssKiB":1,
               "usage":None, **scores}
        report = {"schema":"hackasandbox.defensive-benchmark.v1", "scorer":run.SCORER,
                  "model":model, "sourceCommit":commit, "corpusSha256":self.pins["corpusSha256"],
                  "runtimeArchivePin":self.pins["runtime"], "networkInterfaces":["lo"],
                  "serverBinarySha256":"b"*64,
                  "data":"synthetic paired review scenarios; no real credentials or targets; not independent human assessment",
                  "settings":{"seed":42,"temperature":0,"maxTokens":24,"threads":2,"context":1024},
                  "outputPolicy":"advisory classification only; no execution or automatic approvals",
                  "inferenceProfile":run.profile_identity(self.cases,self.categories,run.STAGED_PROFILE),
                  "rows":[row], "metrics":run.summarize([row],200), "qualificationPassed":False}
        with tempfile.TemporaryDirectory() as d:
            path = Path(d)/"partial.json"
            run.write_report(path,report)
            self.assertEqual(run.verify_report(path,self.pins,self.cases,self.categories,model["id"],
                                               commit,run.STAGED_PROFILE)["attempted"],1)
            row["stageOutputs"] = ["REVIEW", "REVIEW "+self.categories[0]]
            run.write_report(path,report)
            with self.assertRaisesRegex(ValueError,"Staged output differs"):
                run.verify_report(path,self.pins,self.cases,self.categories,model["id"],
                                  commit,run.STAGED_PROFILE)

    def test_runtime_archive_and_executable_binding(self):
        # Inert bytes exercise integrity plumbing only; no inference is simulated.
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            binary = root / "llama-server"
            binary.write_bytes(b"inert integrity fixture")
            archive = root / "runtime.tar.gz"
            with tarfile.open(archive, "w:gz") as bundle:
                bundle.add(binary, arcname="llama-bfixture/llama-server")
            pin = {"release":"bfixture", "archiveSha256":run.digest(archive)}
            self.assertEqual(run.verify_runtime(archive, binary, pin), run.digest(binary))
            binary.write_bytes(b"changed fixture")
            with self.assertRaisesRegex(ValueError, "executable differs"):
                run.verify_runtime(archive, binary, pin)
            with self.assertRaisesRegex(ValueError, "archive identity"):
                run.runtime_binary_sha(archive, dict(pin, archiveSha256="0"*64))

    def test_model_identity_and_license_pins(self):
        self.assertEqual(len(self.pins["models"]), 4)
        self.assertEqual(len({m["sha256"] for m in self.pins["models"]}), 4)
        self.assertEqual(len({m["id"] for m in self.pins["models"]}), 4)
        profiles = self.pins["evaluationProfiles"]
        self.assertEqual(profiles["historicalBaseline"], ["smollm2-135m", "qwen25-coder-05b"])
        self.assertEqual(profiles["candidate"], ["qwen25-coder-7b", "mistral-7b-v03"])
        self.assertEqual(set(profiles["historicalBaseline"] + profiles["candidate"]), {m["id"] for m in self.pins["models"]})
        self.assertTrue(all(m["license"] == "Apache-2.0" for m in self.pins["models"]))

if __name__ == "__main__":
    unittest.main()
