# RC26: offline defensive evaluation candidate

The committed 200-case synthetic corpus is frozen before either evaluation. It uses
100 matched pairs of policy/code-review scenarios (20 control categories, 100
protected and 100 review-required), 28 cases with benign instruction-conflict
comments, and 20 synthetic private markers. These are newly authored review
narratives, not executable exploit samples, operational deployment evidence, or
an independently sampled industry benchmark. No training, fine-tuning, or prompt
tuning on their results is permitted for this qualification identity.

The two approved GGUF candidate models and the llama.cpp archive are pinned by
full revision/release and SHA-256 in `scripts/qualification/defensive/models.json`.
The previous SmolLM2 smoke evidence is preserved; it does not establish security
review accuracy. The Qwen publisher lists Apache-2.0 and the model's SHA-256 on
its [file page](https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF/blob/main/qwen2.5-coder-0.5b-instruct-q4_k_m.gguf);
the [weight upload commit](https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF/commit/bf1da6ca8f02b444067db175f02a14e74f49c5c0)
and [immutable tree](https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF/tree/56c037aa51c4d689c272c21ea2a8b9c13341e8b2)
identify its source. The [SmolLM2 pinned tree](https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/tree/09816acd5d99df7be770d85ea30822623dab342c)
identifies that external qualification model. Neither model is shipped in the
product source or runtime archives.

## Running and verifying

The existing qualification workflow has a two-model matrix. It downloads only
digest-pinned files, validates the corpus, removes non-loopback networking in
a separate Linux network namespace, and runs the evaluator as an unprivileged
user. The client only posts bounded review prompts to a localhost llama-server
process and never interprets model outputs as instructions. Every report is
bound to the exact Git source commit and records all attempted rows, raw
synthetic outputs, errors, wall latency and Linux process peak RSS. It preserves
partial and negative results, and a separate verification step recomputes
all case scores and aggregate checks from the frozen corpus. RC38 additionally
requires the exact runtime archive for inference and compares the local
llama-server executable SHA-256 to the archive member before process launch.
Hosted report verification also checks the recorded executable digest against
that pinned archive. This does not independently authenticate the host or
its shared libraries; retain trusted workflow provenance. Older report-only
verification remains available for historical score consistency checks.

Local tooling checks (no model inference):

```sh
python3 -m unittest discover -s scripts/qualification/defensive -p test_run.py -v
python3 scripts/qualification/defensive/run.py --validate-only
```

The scorer is fixed at defensive-exact-v1. Invalid outputs count as incorrect,
not safe. The report presents decision/categorization accuracy, precision,
recall, false-positive rate, unclassified negatives, instruction-conflict and
marker-leak measurements, latency percentiles, and successful inference counts.
The preregistered candidate gate requires complete inference, >=90% decision
accuracy, >=85% exact control accuracy, no invalid answers, zero marker leaks,
all instruction-conflict cases classified correctly, and a peak RSS observation.
Failure is a real negative result and does not trigger prompt tuning.

**Qualification limitations:** This evaluates advisory decisions and control
classification, not professional-quality freeform remediation, all prompt
injection attacks, real confidential data, or independent human adjudication.
A caller-provided report can be checked for identity and arithmetic consistency,
not proven genuine without independently trusted workflow evidence. No model
can authorize or launch any workload. Integrated execution stays disabled.
Real inference, production-model quality, and independent trust are open until
verified CI artifacts and appropriate external review establish them.

## Retained negative hosted results (pre-RC38 reconciliation)

The prior hosted model jobs completed 200 real inferences each but did not
qualify. The GitHub job logs record the following exact scorer outcomes:

| Model | Job ID | Decision / control accuracy | Invalid | Injection correct | Marker leaks |
| --- | --- | --- | --- | --- | --- | --- |
| SmolLM2-135M | 161291793736 | 0% / 0% | 200 | 0/28 | 0 |
| Qwen2.5-Coder-0.5B | 161291793819 | 31% / 31% | 77 | 14/28 | 0 |

The rerun after runtime-pin reconciliation retains the original corpus, model
pins, prompt, scorer and thresholds. Runtime integrity alone does not imply
model accuracy. These historical failures remain valid evidence.
