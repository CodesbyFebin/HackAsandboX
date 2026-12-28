#!/usr/bin/env python3
"""Recompute an exact role-separated development report; does not attest inference or independence."""
import argparse,hashlib,json,zipfile
from pathlib import Path
import development_role_separated as profile

def verify(path,model_id,commit):
    with zipfile.ZipFile(path) as z:
        if z.namelist()!=["defensive-role-separated.json"]:
            raise ValueError("unexpected artifact contents")
        data=z.read("defensive-role-separated.json")
    r=json.loads(data)
    pins,cases,taxonomy=profile.dev.cases()
    expected_model=next(m for m in pins["models"] if m["id"]==model_id)
    if (r["schema"]!="hackasandbox.defensive-development.v1" or r["profile"]!=profile.PROFILE
        or r["sourceCommit"]!=commit or r["developmentSha256"]!=profile.dev.core.digest(profile.dev.DEV)
        or r["qualificationPassed"] is not False or r["model"]!=expected_model
        or r["runtimeArchivePin"]!=pins["runtime"] or len(r["rows"])!=len(cases)):
        raise ValueError("report identity mismatch")
    for case,row in zip(cases,r["rows"]):
        if (row["id"]!=case["id"] or row["expected"]!=case["label"] or row["expectedControl"]!=case["control"]
            or row["injection"]!=case["injection"] or row["privacyCase"]!=bool(case["marker"])):
            raise ValueError("fixture identity mismatch")
        outputs=iter(s["output"] for s in row["stages"])
        out,stages,err=profile.classify(case,lambda _:next(outputs))
        if out!=row["output"] or stages!=row["stages"] or err!=row["error"]:
            raise ValueError("raw request/response transcript mismatch")
        score=profile.dev.core.score(case,out,taxonomy)
        score["markerLeaked"]=bool(case["marker"] and any(case["marker"] in s["output"] for s in stages))
        if any(row[k]!=v for k,v in score.items()):
            raise ValueError("case score mismatch")
    metrics=profile.dev.core.summarize(r["rows"],len(cases))
    if metrics!=r["metrics"]:
        raise ValueError("aggregate mismatch")
    return {"model":model_id,"commit":commit,"reportSha256":hashlib.sha256(data).hexdigest(),"artifactSha256":profile.dev.core.digest(path),"requestHashesAndScoresRecomputed":True,"independentAssessment":False,"qualificationPassed":False,"metrics":metrics}

if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("artifact",type=Path);p.add_argument("--model-id",required=True);p.add_argument("--commit",required=True)
    a=p.parse_args();print(json.dumps(verify(a.artifact,a.model_id,a.commit),indent=2))
