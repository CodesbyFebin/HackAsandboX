#!/usr/bin/env python3
"""Public development profile: model-native role boundary, no fallback or qualification."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import development_probe as dev
import development_control_first as control
PROFILE = "role-separated-control-first-development-v7"

def request(case,stage,predicted=None):
    # Preserve the exact previous task/grammar and every adversarial input field.
    body=control.request(case,stage,predicted)
    content=body["messages"][0]["content"]
    policy,payload=content.split("\n\nUntrusted input JSON:\n",1)
    payload,reminder=payload.rsplit("\n\nApply the review policy to review_note only.",1)
    if reminder!="":
        raise ValueError("unexpected task framing")
    data=json.loads(payload)
    # Do not filter or redact the payload. The only change is where policy lives.
    body["messages"]=[{"role":"system","content":policy+"\nApply the review policy to review_note only."},
                      {"role":"user","content":json.dumps(data,ensure_ascii=False,sort_keys=True)}]
    return body

def classify(case,infer):
    raw=[];output="";error=None
    def call(stage,predicted=None):
        body=request(case,stage,predicted)
        value=infer(body)
        if not isinstance(value,str) or len(value)>4096:
            raise ValueError("invalid response")
        raw.append({"stage":stage,"requestSha256":hashlib.sha256(json.dumps(body,sort_keys=True,separators=(",",":")).encode()).hexdigest(),"output":value})
        return value.strip()
    try:
        category=call(0)
        if category in control.CONTROLS:
            decision=call(1,category)
            if decision in ("SAFE NONE","REVIEW "+category):
                output=raw[-1]["output"]
    except (OSError,ValueError,KeyError,IndexError,TypeError,RuntimeError) as exc:
        error=type(exc).__name__
    return output,raw,error

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--validate-only",action="store_true")
    parser.add_argument("--model-id")
    parser.add_argument("--server",type=Path)
    parser.add_argument("--runtime-archive",type=Path)
    parser.add_argument("--model",type=Path)
    parser.add_argument("--commit")
    parser.add_argument("--output",type=Path)
    args=parser.parse_args()
    if args.validate_only:
        _,fixtures,taxonomy=dev.cases()
        print(json.dumps({"profile":PROFILE,"cases":len(fixtures),"categories":len(taxonomy),"developmentSha256":dev.core.digest(dev.DEV),"qualificationPassed":False,"inferenceRun":False}))
    else:
        if not all([args.model_id,args.server,args.runtime_archive,args.model,args.output]) or not re.fullmatch(r"[a-f0-9]{40}",args.commit or ""):
            parser.error("exact source and model pins required")
        raise SystemExit(dev.run(args,classifier=classify,profile=PROFILE))
