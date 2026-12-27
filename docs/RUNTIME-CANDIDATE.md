# RC30.2 Linux x86_64 runtime candidate — not release approval

This candidate contains committed source, built static portal output, a
normalized archive of the locked Linux node_modules tree and the source SBOM.
The runtime requires Node 24 and Python 3.12 on Linux x86_64; it needs no pnpm
registry installation. The dependency payload includes the pinned local
Wrangler/workerd tools and full lockfile dependency set, including some
development tooling; it is not a minimal production deployment. Package
symlinks are relative and checked before restore. No mutable pnpm store, local
database, environment secret, Git metadata or private signing key is packaged.

Use the verifier from a separately trusted checkout of the matching commit:

```sh
python3 scripts/runtime_bundle.py verify "$ZIP" --sha256 "$PINNED_SHA256" --commit "$COMMIT" --extract ./runtime-test
cd runtime-test
bash scripts/start-runtime.sh
```

Startup defaults to loopback port 8789 and accepts only an explicit `--port PORT` override (or `--help`). Arbitrary Wrangler switches, including remote mode and bind/config overrides, are rejected before initialization.

The start script builds the dynamic Workers portal locally from the bundled dependencies, applies the committed D1 migrations to the local persisted workspace database (including on subsequent startups), and runs the existing local portal on loopback only. It stops if migration fails. The runtime CI verifies both the homepage and the anonymous workspace API on a fresh database; the local portal is not a replacement for the production authentication proxy. It does not
start a workload worker or external targeting. Operator-supplied PostgreSQL,
rootless Docker, model weights, integration keys and independent trust anchors
remain separate. Verify the independent GitHub workflow attestation where
available; an embedded checksum is not a signer identity.

Negative reproducibility evidence: two clean dynamic portal builds, even with
the same commit-derived build ID, produced different chunk hashes. Vinext's
preview-credential generator uses independent random bytes for signing and
encryption keys. Do not make these credentials deterministic or ship one
shared compiled dynamic build. The archive instead compares independent fresh
static builds and dependency payloads; dynamic build is recipient-local. This
is an offline install-and-build candidate, not a reproducible prebuilt dynamic
Workers distribution. The workflow verifies/extracts it and tests local HTTP
startup. Installed OS inventories, licensing and human accessibility
review, independent custody/checkpoints, governed multi-model benchmark and full
production qualification remain open. No artifact is labelled FINAL or released.

The first local online-installed dependency tree and a subsequent clean offline install differed (126 tar entries). Two subsequent offline installs reused package bytes but failed the pnpm release-age policy metadata check (ERR_PNPM_NO_OFFLINE_META); those incomplete trees are not qualifying build inputs. Reproducibility must be assessed with identically configured, successful policy-checked installs, not by reusing one prepared payload. Dependency acquisition during build may use the registry; the extracted candidate does not need package-manager access. No policy checks are suppressed. The existing Pages service definition is unchanged; its PostgreSQL service tag remains outside this candidate workflow.
