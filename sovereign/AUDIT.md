# Sovereign OS audit and qualification — 30 October 2026

Scope: HackAsandboX PRs #1–#8 combined, including the Sovereign control service, repository test worker, local business ledger, owned-source review and optional WebLLM adapter. This is an engineering review, not an independent penetration test or production certification.

## Fixed in this change

- Evidence exports previously contained only hashes. Raw UTF-8 artifacts now persist atomically with receipts and export alongside them; the independent verifier checks signature, manifest and actual bytes. Incomplete legacy or tampered evidence fails closed before approval consumption.
- Expired export approvals could leave tasks stuck in `approved`. They now return to review. Operators can cancel tasks, revoking worker leases. No approval authorizes deployment or network activity.
- Database history was unlimited despite active-task limits. Retained tasks and invoices now have explicit 1,000-record caps; sensitive data directories and signing keys are restricted locally.
- An actual background coding-test worker now claims supported tasks, validates an operator-allowlisted local Git mirror and exact commit, stages bounded source, executes only offline Node tests under a pinned local image, renews leases and removes its container. No arbitrary task-supplied host command or repository URL is executed.
- Business commits now use exact payload digests and expiring single-use nonces. Invoice commit and stock deductions share a SQLite transaction; race-sensitive stock rechecks and rollback have tests.
- The browser can load operator-mirrored WebLLM assets with same-origin validation and an external-connection-blocking CSP. Model files and runtime are not included. Asset-root traversal/symlink escapes are denied.
- Workflow conflicts across dependency PRs were resolved without dropping Sovereign checks. CI now runs all JS/TS tests, TypeScript, strict Sovereign lint, full app build, Python checks and static portal checks.

## Observed validation

- Combined locked dependency install: passed with Next 16.4.2, Recharts 3.10.1 and json-rpc-2.0 1.8.1.
- All application and Sovereign JavaScript/TypeScript tests: 81 passed after the final evidence-integrity regression was added.
- TypeScript `tsc --noEmit`: passed.
- `npm run build`: passed on the combined dependency tree.
- Sovereign ESLint: zero errors and warnings.
- Python kit: 14 tests run, 13 passed and one Docker-dependent integration test skipped.
- Static portal build and integrity check: eight routes passed metadata/link/source checks.
- `git diff --check`: passed.

## Unresolved findings / release limits

| Area | Evidence and remaining work |
|---|---|
| Legacy repository lint | Full ESLint reported 82 errors and 22 legacy warnings (mainly explicit `any` and React hook rules). These predate this audit slice. They are not suppressed, fixed by configuration changes or counted as passing. Sovereign has its own strict lint gate. |
| Live sandbox isolation | Neither Docker nor kubectl exists in the validation environment. Worker protocol tests use a fixture executor; they do not qualify container isolation. Install and verify rootless Docker on an operator-owned Linux host before use. |
| Kubernetes | Job planner and network/quotas manifests exist. No operator, cluster rollout or recovery drill is implemented or tested. Kata handler and enforcing CNI must be independently verified. |
| Model inference | OpenCode and WebLLM adapters have contract tests. No installed model, local GPU, weights mirror or live provider was available; no inference executed. Offline worker runs tests, not agent-generated edits. |
| External project integration | Local business/source-review slices work independently. Upstream MeTaBoss and MetaPen services, WhatsApp, payments and deployments are not connected. |
| Security assessment | Source review is heuristic only, not a pentest or vulnerability guarantee. Arbitrary remote targets are not supported. |
| zkVM | No proving library/program specification was supplied or integrated. Receipts explicitly say `not_generated`; signed reports do not prove execution. |
| Identity and tenancy | Installation-wide operator/worker roles only; no OIDC or per-user/project authorization. Keep service loopback-only. |
| Durable operations | Single service process/SQLite volume; no PostgreSQL migration, distributed queue, backup/restore qualification or external audit anchoring. |
| Worker crash recovery | Expired leases fence results, but a crashed worker can leave an orphan container. Supervisor/reaper and host resource qualification remain required. |
| Frontend device QA | HTTP contracts and escaping use are tested/reviewed. No WebGPU browser device test or visual accessibility audit was available. |

No 100/100 score, complete private agent autonomy or production-readiness claim is made. The remaining issues above require implementation and/or an actual operator runtime. Do not infer model privacy or hardware isolation from adapter configuration alone.


## Source-release follow-up

The private inference route and agent-mode queue/worker/harness are now code-integrated. Agent mode runs an operator-supplied OpenCode + CPU llama.cpp image inside a networkless container and returns a patch and tests; inference, image and GGUF runtime qualification are still pending. The independent console has an init/doctor/start/worker manager and reviewable user-service files. Source packaging now exports committed objects with per-file digests and rejects runtime/credential paths. See `RELEASE.md` for exact prerequisites and boundaries. The earlier 81-test count describes the audited foundation; current CI reports the expanded release suite.


## Builder studio qualification

The release adds original builder UI code, versioned workspace storage, bounded local-model chat, explicit proposed-file apply/discard and network-restricted capability previews. New regression tests cover stale writes/proposals, file traversal, credential paths, model failures, role enforcement, preview headers and verify-only routing. Optional payment verification is loopback-only, allowlisted, bounded and contains no settlement implementation. No supplied runtime databases, environment secrets or Git metadata were imported. Live browser/WebGPU/AI/Docker/chain qualification remains pending; reference assets are not evidence of a working deployed capability.

## Provenance and ASVS follow-up

See [the versioned ASVS 5.0.0 gap map](../docs/wiki/AUDIT.md). The current expanded suite has 100 JS/TS tests, including 42 Sovereign tests. Vendor checks now bind retained license/source bytes to reviewed upstream commits and fail CI on unrecorded additions. This is scoped inventory coverage, not a complete licensing clearance. The Jolt adapter stores opaque bytes only; no prover/verifier, PQC or containment proof is integrated.

## Ultimate 5.0 MAX RC1 — reproduced and fixed (26 December 2026)

Environment: Node v24.24.0, pnpm 11.25.0, Linux x86_64, no Docker, no GPU or model weights. Every check below was run on this revision; none of it is a live container, cluster or model qualification.

### Reproduced before changing code

| Check | Result on `main` at 7986e62 |
|---|---|
| `node --experimental-strip-types --test tests/*.test.mjs sovereign/tests/*.test.mjs` | 100 tests, 100 passed, 0 failed |
| `tsc --noEmit` | passed |
| `eslint sovereign --max-warnings 0` | passed, zero problems |
| `eslint .` (full repository) | 82 errors, 22 warnings (75 `no-explicit-any`, 21 `no-unused-vars`, 6 React hook rules, 1 `prefer-const`) |
| `npm run build` | passed |
| `node scripts/build-pages.mjs` and `check-pages.mjs` | 8 routes built and verified |
| `python3 -m unittest discover -s hacksandbox/tests` | 14 tests, 13 passed, 1 Docker-dependent test skipped |
| `package.json` identity | `site-creator-vinext-starter` 0.1.0, no `test` script |
| `sovereign/README.md` test count | stated 27 Sovereign tests against 42 measured |
| `docs/wiki/AUDIT.md` | stated 100/42/58, consistent with the run |

### Fixed in RC1

- Scoped identities and project authorization: optional `tokens` on the server with roles, explicit scopes and project lists; project-scoped tokens are confined to task, status, audit and key routes; unknown scopes, duplicate or short tokens and worker tokens with project lists are rejected at startup.
- Signing-key rotation and revocation: receipts carry `keyId`; a `keys.json` trust registry records `active`, `retired` and `revoked` keys and validates each key against its fingerprint; `verifyReceipt`, evidence export and `sovereign/verify.mjs` all accept the registry and fail closed for unknown or revoked keys.
- Audit anchoring: `control.checkpoint()` signs the audit head and `control.verifyCheckpoint()` recomputes the full chain, rejecting a rewritten chain, an altered checkpoint or an untrusted key.
- Backup and restore: `sovereign/backup.mjs` writes a consistent `VACUUM INTO` snapshot with the signing key and trust registry plus a signed manifest; restore verifies digests and signature, clears stale WAL/SHM files, checks integrity and the audit head, and requires `--force` to replace a live database.
- Worker crash reconciliation: containers carry owner, task and worker labels; the worker removes owner-labelled containers older than the 120-minute grace period at start-up and after a failed attempt.
- Metadata and documentation: package renamed to `hackasandbox-sovereign-os` 5.0.0-rc.1 with `test`, `test:portal`, `test:sovereign`, `typecheck` and `test:evidence` scripts; `docs/test-evidence.json` records measured counts and `scripts/test-evidence.mjs --check` fails when README, `sovereign/README.md` or `docs/wiki/AUDIT.md` disagree.
- Nine new Sovereign tests cover rotation, revocation, registry tampering, checkpoint tampering, backup/restore round-trip and tamper rejection, orphan reconciliation and scoped-token authorization.

### Still unqualified after RC1

| Finding | Status |
|---|---|
| Live container isolation | Not run: no Docker or rootless daemon in the validation environment. Needs an operator host with rootless Docker and a digest-pinned image. |
| Offline private model inference | Not run: no GGUF weights, GPU or OpenCode server available. |
| OIDC and multi-tenant isolation | Not implemented: RC1 adds scoped local tokens only. |
| PostgreSQL production backend | Not implemented: single-process SQLite remains. |
| Kubernetes execution and lifecycle | Not implemented. |
| Artifact storage encryption | Not implemented. |
| Legacy full-repository lint | Not fixed: 82 errors and 22 warnings remain; the Sovereign lint gate stays at zero. |
| Browser/device QA | Not added: no Firefox or WebKit run in this environment. |
| zkVM proof, MeTaBoss and MetaPen upstream integration | Not implemented. |

## Ultimate 5.0 MAX RC2 — backup trust, staged restore, artifact encryption, project scoping (26 December 2026)

RC1 was re-verified before extending it: 109/109 JS/TS tests passed at commit 499eaa3 on Node v24.24.0, and the four source-level backup findings were confirmed by reading `sovereign/backup.mjs` at that commit.

### Confirmed in RC1 and fixed in RC2

| Finding | RC1 behaviour | RC2 behaviour |
|---|---|---|
| P0 Backup trust | `verifyBackup` verified the manifest with the public key carried in the manifest | `verifyBackup(manifest, { trusted })` requires a public key or trust registry supplied by the caller, matches the manifest key id to it, and rejects revoked or fingerprint-mismatched registry entries; a missing anchor is an error, never a pass |
| P0 Staged restore | `restore` renamed the database into place and checked integrity and the audit head afterwards | `restore` copies the backup into a staging directory, checks integrity, audit-chain continuity, audit head, row counts, registry fingerprints and the unsealed key fingerprint there, and only then swaps files into place with rollback on error; a failed restore leaves the live database byte-for-byte intact |
| P1 Signing key in backups | the private key was copied next to the database as a PEM file | the signing key is sealed with scrypt (N=2^15, r=8, p=1) and AES-256-GCM; backup without a passphrase of at least 12 characters is refused; restore without the correct passphrase fails authentication; no clear-text key file is written |
| P1 Trust registry on restore | the registry was copied only when the backup had one, leaving a stale destination registry in place | backup always includes the trust registry and the artifact key; restore rejects a manifest without a registry and replaces the destination registry, so the destination cannot keep an unrelated key |
| P0 Cross-project routes | project-scoped tokens could read the whole `/v1/audit` log and the key routes | `/v1/audit` is filtered to the token's projects; `/v1/keys*`, `/v1/audit/checkpoint`, `/v1/audit/verify` and every other installation route return 403 for project-scoped tokens; a new test walks each protected route |

### Added in RC2

- Artifact encryption at rest: artifact content is stored as AES-256-GCM ciphertext (`enc:v1:` prefix, per-row IV, key in `artifact.key` with mode 0600); reads authenticate and decrypt, a tampered row fails with 409 instead of returning bytes; legacy plaintext rows still read.
- `control.taskProjects()` supports the project-filtered audit view.
- Five new Sovereign tests: backup trust-anchor requirements, staged-restore failure leaving the destination intact, registry replacement and rejection of registry-less backups, authenticated artifact encryption and tamper detection, and cross-project denial on every protected route.

### Checked in RC2

| Check | Result |
|---|---|
| JS/TS tests | 114 passed, 0 failed (56 Sovereign, 58 portal) |
| `tsc --noEmit` | passed |
| `eslint sovereign --max-warnings 0` | passed |
| `npm run build`, Pages build and check | passed |
| Python kit | 13 passed, 1 skipped (Docker-dependent) |
| `node scripts/test-evidence.mjs --check` | passed |
| `node scripts/vendor-manifest.mjs --check` | passed |
| `eslint .` | 82 errors, 22 warnings (unchanged) |

### Still unqualified after RC2

Live rootless Docker isolation and crash recovery on a real daemon; offline model inference; OIDC; PostgreSQL; Kubernetes execution; Chromium/Firefox/WebKit device QA; zkVM proof generation; MeTaBoss and MetaPen connectors; legacy lint (82 errors, 22 warnings). None of these can be executed in the validation environment, and none is claimed.

## Ultimate 5.0 MAX RC3 — encryption lifecycle, key lifecycle, strict registry (26 December 2026)

RC2 was re-verified before extending it: 114/114 JS/TS tests passed at commit 74638df on Node v24.24.0, and the seven source-level findings were confirmed in `sovereign/core.mjs` at that commit.

### Confirmed in RC2 and fixed in RC3

| Finding | RC3 behaviour |
|---|---|
| P0 Artifact ciphertext not bound to task or file name | AES-256-GCM now authenticates `hackasandbox.artifact.v2|<taskId>|<name>|<keyId>` as AAD; a ciphertext moved to another task or file name fails with 409 |
| P0 Plaintext accepted as a legacy fallback | reads reject any row that is not `enc:v2:`; `migrateArtifacts()` converts plaintext and RC2 `enc:v1:` rows inside a transaction and runs when the control plane opens; an unmigrated row is a 409, never returned |
| P1 No artifact key rotation | versioned `artifact-keys.json` registry (one active key, retired keys kept for reading); `rotateArtifactKey()` adds a key, retires the previous one and re-encrypts every row in one transaction; POST `/v1/artifact-keys/rotate` |
| P1 Signing-key rotation updated key and registry separately | two-phase swap through `signing.pem.next` and `keys.json.next`; `recoverKeyState()` rolls forward on start-up when the staged registry exists and discards an uncommitted staged key |
| P1 Retired private keys kept on disk | rotation no longer archives the old private key; any `retired-*.pem` left in the data directory is deleted at start-up |
| P1 Registry accepted any non-revoked status | `validateTrustRegistry` enforces schema, statuses `active`/`retired`/`revoked`, at most one active key, a timestamp on retired and revoked entries and a fingerprint match on every entry; verification accepts only `active` and `retired` |
| P2 Key ids used 64 bits of the fingerprint | new ids are `ed25519:` plus the full 64-hex SHA-256 fingerprint; RC1/RC2 short ids still resolve through prefix matching for existing entries and receipts |

### Added in RC3

Eight new Sovereign tests: ciphertext substitution between tasks and file names, plaintext and `enc:v1:` migration with rejection on read, automatic migration on reopen, artifact key rotation, interrupted signing-key rotation roll-forward and roll-back, retired private key removal, strict registry validation and full-length key ids with legacy resolution.

### Checked in RC3

| Check | Result |
|---|---|
| JS/TS tests | 122 passed, 0 failed (64 Sovereign, 58 portal) |
| `tsc --noEmit` | passed |
| `eslint sovereign --max-warnings 0` | passed |
| `npm run build`, Pages build and check | passed |
| Python kit | 13 passed, 1 skipped (Docker-dependent) |
| `node scripts/test-evidence.mjs --check` | passed |
| `node scripts/vendor-manifest.mjs --check` | passed |
| `eslint .` | 82 errors, 22 warnings (unchanged) |

### Not done in RC3

Legacy lint remediation (82 errors, 22 warnings) was not attempted: the `no-explicit-any` debt sits in dense React components and needs real data types, and a rushed sweep risked breaking the build. Browser QA (Chromium, Firefox, WebKit), SBOM and signed build provenance, live rootless Docker isolation and crash recovery, offline model inference, OIDC, PostgreSQL, Kubernetes, zkVM proofs and MeTaBoss/MetaPen connectors are all still open; none is claimed.

## Ultimate 5.0 MAX RC4 (partial) — adversarial qualification tests and lint remediation (26 December 2026)

RC3 was re-verified before extending it: 122/122 JS/TS tests passed at commit 08c2326 on Node v24.24.0.

### Added: nine adversarial qualification tests

| Area | Test |
|---|---|
| Interrupted migration | a sealing failure part-way through `migrateArtifacts()` rolls the transaction back and the retry migrates every row; an uncommitted write from another connection leaves the database consistent on reopen |
| Interrupted key rotation | a crash between the registry write and the re-encryption leaves the new key active, rows readable under the retired key, and the retry re-encrypts them |
| Concurrent write during rotation | a row sealed under the retired key stays readable and is re-encrypted by `reencryptArtifacts()` |
| Backup after several rotations | two signing rotations and two artifact rotations, then backup, restore and reopen: receipts verify, artifacts decrypt, checkpoint verifies |
| Pinned trust anchor | a backup verifies only against the key that signed it; a rotated key and a registry with both keys behave as expected |
| Identifier ambiguity | `sealArtifact` rejects a task id or file name outside the safe charset, so the AAD delimiter cannot be injected; malformed `enc:v2:` values are rejected with 409 |
| Key file permissions | signing key, trust registry, artifact key registry and every backup sidecar are written 0600; a loose key mode is tightened when the control plane opens |
| Registry substitution | revoked, substituted and malformed registries fail closed; a registry with an unknown status is rejected on open |

The control plane also rejects a stored artifact whose task id, name or ciphertext shape does not match the `enc:v2:` format.

### Legacy lint remediation (partial)

| Before | After |
|---|---|
| 82 errors, 22 warnings | 24 errors, 1 warning |
| — | fixed: 21 unused variables and imports, 1 `prefer-const`, 51 `no-explicit-any`, 15 `catch(e:any)` handlers, 2 `set-state-in-effect` findings |

Fixed in full: every `lib/*.ts` module, every API route (`app/api/*`, `app/mcp/route.ts`), `app/hacksandbox.tsx`, `app/fresh-updates.tsx`, `app/platform-additions.tsx` and `app/launchpad.tsx`. Remaining, all in `app/hub.tsx`: 20 `no-explicit-any` (its state mixes two event shapes, so typing it needs a union refactor), 2 `purity` (`Date.now()` in a render-path helper), 1 `set-state-in-effect`, 1 `immutability` (`location.hash` assignment) and 1 `exhaustive-deps` warning.

### Checked in RC4 (partial)

| Check | Result |
|---|---|
| JS/TS tests | 131 passed, 0 failed (73 Sovereign, 58 portal) |
| `tsc --noEmit` | passed |
| `eslint sovereign --max-warnings 0` | passed |
| `npm run build`, Pages build and check | passed |
| Python kit | 13 passed, 1 skipped (Docker-dependent) |
| `node scripts/test-evidence.mjs --check` | passed |
| `node scripts/vendor-manifest.mjs --check` | passed |
| `eslint .` | 24 errors, 1 warning |

### Not done (external or too large for this environment)

Real rootless Docker isolation, offline GGUF inference, OIDC, PostgreSQL, Kubernetes, Chromium/Firefox/WebKit browser CI, native zkVM proofs, MeTaBoss and MetaPen connectors, CycloneDX SBOM and signed provenance, performance and disaster-recovery qualification. None of these can be executed in this validation environment (no Docker daemon, no model weights, no identity provider, no cluster, no browser farm) and none is claimed.

## Ultimate 5.0 MAX RC4 Final — zero legacy lint (26 December 2026)

The 25 remaining findings were all in `app/hub.tsx`. They are now resolved without disabling a rule.

| Change | Detail |
|---|---|
| Discriminated union for the event list | `HubEvent` (catalog and hosted events share one normalized shape) and `ModalState` (event, delete, skill, project or a bare dialog type) are unions, so `modal.event` is only reachable after a `type === "event"` check |
| Typed ingestion boundaries | `refresh()` parses the API payload into `Rec[]`, `HostedRecord[]`, `Showcase[]`, `DiscoveredEvent[]`, `HubUser` and `HubSync`; hosted records are normalized with defaults before they enter the list |
| Typed records | `Rec.body` is `RecBody` (`name`, `idea`, `repo`, `files`, `eventId`, `description`, `url`) instead of `any`; `WorkspaceProject` in `app/hacksandbox.tsx` matches |
| Pure helpers extracted | `lib/hub-events.ts` holds `eventStatus`, `filterEvents`, `sortEvents` and `viewFromHash`; the component calls them |
| Render purity | the current time is captured into `loadedAt` when the payload arrives instead of calling `Date.now()` during render |
| Effect rules | `toast` and `refresh` are `useCallback` values, the mount fetch is deferred out of the effect body and `refresh` is in the dependency list |
| Navigation | `go()` uses `window.history.pushState` instead of assigning `location.hash` |

### Added in RC4 Final

- `tests/hub-events.test.mjs`: four regression tests for event status at the start/end boundary, query/category/status/saved filtering, deadline and start sorting without mutating the input, and hash-to-view navigation (including prototype keys).
- CI now runs `npm run lint` (`eslint . --max-warnings 0`) after the Sovereign lint gate, and the `lint` script itself carries `--max-warnings 0`.

### Checked in RC4 Final

| Check | Result |
|---|---|
| JS/TS tests | 135 passed, 0 failed (73 Sovereign, 62 portal) |
| `tsc --noEmit` | passed |
| `npm run lint` (whole repository, `--max-warnings 0`) | 0 problems |
| `eslint sovereign --max-warnings 0` | passed |
| `npm run build`, Pages build and check | passed |
| Python kit | 13 passed, 1 skipped (Docker-dependent) |
| `node scripts/test-evidence.mjs --check` | passed |
| `node scripts/vendor-manifest.mjs --check` | passed |

### Still open

RC5 and RC6 (rootless Docker isolation, crash recovery, offline GGUF inference, OIDC, PostgreSQL, Kubernetes, three-browser QA, performance benchmarks, native zkVM, MeTaBoss/MetaPen/AirZk/AgentGit/GitDrive/KeraLLM connectors, CycloneDX SBOM, signed provenance, disaster recovery) are not implemented and cannot be executed in this environment; none is claimed.

## Ultimate 5.0 MAX RC5 (part) — PostgreSQL migration, rollback and verified mirror (26 December 2026)

RC4 Final was re-verified first: 135/135 tests passed at commit 0891768 with zero lint findings and a green CI run.

`sovereign/pg-migrate.mjs` adds a PostgreSQL 16 mirror of the control store, run against a real server (PostgreSQL 16.2 started locally with `pgserver`; the CI job uses a `postgres:16` service container).

| Capability | Detail |
|---|---|
| Versioned migrations | `001_control_tables` creates `sovereign_tasks`, `sovereign_artifacts` and `sovereign_audit`; `002_control_indexes` adds the state and task indexes; `sovereign_migrations` records what is applied |
| Rollback | `rollback(client, steps)` reverts migrations in reverse order inside a transaction; rolling back `002` drops the indexes, rolling back `001` drops the tables |
| Verified mirror | `syncControl` copies tasks, artifacts and the audit chain from the SQLite control database inside one transaction, refuses a source with a broken audit chain, and `verifyMirror` checks row counts, the recomputed audit chain and the head hash against the source |
| Concurrency | the sync takes a `pg_advisory_xact_lock`, so concurrent synchronisers serialise; three parallel syncs leave one consistent mirror |
| Idempotency | re-running `syncControl` updates rows in place and never duplicates audit entries |
| CLI | `node sovereign/pg-migrate.mjs migrate|rollback|sync|verify --url <postgres-url> [--sqlite control.sqlite] [--steps N]` |

Four new tests in `sovereign/tests/postgres.test.mjs` run when `SOVEREIGN_PG_URL` is set and skip otherwise; the new `postgres` CI job sets it and runs them against a real PostgreSQL service.

### Checked in RC5 (part)

| Check | Result |
|---|---|
| JS/TS tests without a server | 139 tests: 135 passed, 4 PostgreSQL tests skipped |
| JS/TS tests with `SOVEREIGN_PG_URL` set | 139 passed, 0 skipped |
| `npm run lint` (whole repository, `--max-warnings 0`) | 0 problems |
| `tsc --noEmit`, `npm run build`, Pages build/check, Python kit, test-evidence, vendor-manifest | passed |

### Still open

Rootless Docker isolation and crash recovery, offline GGUF inference, OIDC, Kubernetes execution, three-browser QA, performance benchmarks, native zkVM/AirZk, ecosystem connectors, CycloneDX SBOM, signed provenance and disaster-recovery evidence. The SQLite store remains the source of truth; the PostgreSQL path is a mirror with migrations, not a replacement runtime.

## Ultimate 5.0 MAX RC5 Final — PostgreSQL findings PG01–PG06 closed, CycloneDX SBOM (26 December 2026)

The six source-level findings were reproduced against the PostgreSQL mirror and fixed in `sovereign/pg-migrate.mjs`; the mirror tests grew from 4 to 9 and run against a real PostgreSQL 16 server in the `postgres` CI job.

| ID | Fix | Test |
|---|---|---|
| PG01 | `readControl` now runs one SQLite read transaction, so tasks, artifacts and audit come from a single consistent snapshot | an uncommitted write from another connection is not visible in the snapshot |
| PG02 | the advisory lock is taken before the SQLite snapshot and a `sovereign_sync_state` row records the mirrored audit head; a snapshot whose head is behind the mirror is refused as stale, and a head that differs at the same seq is refused as diverged | a `VACUUM INTO` copy taken before a newer task is rejected and leaves the mirror unchanged |
| PG03 | `verifyMirror` compares a SHA-256 digest of every task row (spec, state, timestamps, lease, receipt, approval), every artifact body and every audit row with the source, not just counts; sync repairs tampered mirror rows | tampered artifact, task state and audit event are each detected and repaired by a re-sync |
| PG04 | `migrate` and `rollback` run inside one transaction holding a shared migration advisory lock | three concurrent `migrate` calls apply each migration exactly once |
| PG05 | sync deletes mirror rows that no longer exist in the source (artifacts, tasks, audit) inside the same transaction | deleted artifacts and tasks disappear from the mirror; audit history is preserved |
| PG06 | migrations that drop mirrored data are marked `destructive`; `rollback` refuses them unless `allowDestructive` (CLI `--allow-destructive`) is passed | a guarded rollback of `001_control_tables` fails closed and changes nothing |

### CycloneDX SBOM

`scripts/sbom.mjs` builds a CycloneDX 1.5 BOM from `pnpm-lock.yaml` (889 components: name, version, npm purl, SHA-512 hash decoded from the lockfile integrity), writes `docs/sbom.cdx.json`, and `--check` fails when the committed BOM is stale. CI runs the check after the test-evidence step. Three tests in `tests/sbom.test.mjs` cover lockfile parsing, BOM shape and the committed file.

### Checked in RC5 Final

| Check | Result |
|---|---|
| JS/TS tests without a server | 147 tests: 138 passed, 9 PostgreSQL tests skipped |
| JS/TS tests with `SOVEREIGN_PG_URL` set | 147 passed, 0 skipped |
| `npm run lint` (whole repository, `--max-warnings 0`) | 0 problems |
| `tsc --noEmit`, `npm run build`, Pages build/check, Python kit | passed |
| `node scripts/sbom.mjs --check` | current, 889 components |

### Still open

Rootless Docker isolation and crash recovery, offline GGUF inference, OIDC, Kubernetes execution, three-browser QA, benchmarks, native zkVM/AirZk, ecosystem connectors, signed provenance and disaster-recovery evidence. SQLite remains the runtime store; PostgreSQL is a fenced, content-verified mirror.

## Ultimate 5.0 MAX RC6A — PostgreSQL findings PG07–PG10 and SBOM findings SB01–SB02 (26 December 2026)

RC5 Final was re-verified first: 147 tests passed at commit 0c664a1 with both CI jobs green.

### PostgreSQL findings closed

| ID | Fix | Test |
|---|---|---|
| PG07 | a longer chain is only accepted when it still contains the head that was mirrored last time: the incoming audit row at the mirrored seq must carry the mirrored hash | a second control with a longer but different chain is refused as diverged and leaves the mirror untouched |
| PG08 | schema changes and mirror syncs now take one shared advisory lock (`sovereign-control`) instead of two different keys | a sync blocks while a schema transaction holds the lock, then completes |
| PG09 | sync verifies the mirror inside its own transaction against the snapshot it applied, before commit; `verifyMirror` keeps reading a fresh snapshot for out-of-band checks | a sync racing a writer still reports a consistent result and the next sync converges |
| PG10 | `003_sync_state` is marked destructive, so rolling it back (and losing fencing history) needs `allowDestructive` | guarded rollback of the sync-state table fails closed |

### SBOM findings closed (SB01, SB02)

- SB01: lockfile parsing fails closed. Every package entry must have a readable key and an integrity hash, every snapshot entry must parse, and an unreadable entry throws instead of being skipped. Peer-suffixed snapshot keys (`next@16.4.2(@babel/core@…)`) are now parsed correctly.
- SB02: the BOM carries a `dependencies` graph parsed from the lockfile snapshots (1662 edges across 889 components) and `validateBom` enforces CycloneDX 1.5 structure: format, spec version, component type/name/version, npm purl shape, unique purls, SHA-256/384/512 hex hashes of the right length, one dependency entry per component, and every `dependsOn` ref must be a listed component. `buildBom` runs the validator before returning.
- SB03 remains open: the inventory covers npm packages only; Python, container images, model weights and native binaries are not yet in the BOM.

### Checked in RC6A

| Check | Result |
|---|---|
| JS/TS tests without a server | 153 tests: 141 passed, 12 PostgreSQL tests skipped |
| JS/TS tests with `SOVEREIGN_PG_URL` set | 153 passed, 0 skipped |
| `npm run lint` (whole repository, `--max-warnings 0`) | 0 problems |
| `node scripts/sbom.mjs --check` | current, 889 components, 1662 dependency edges |
| `tsc --noEmit`, `npm run build`, Pages build/check, Python kit | passed |

### Still open

PostgreSQL as a runtime backend, rootless Docker isolation and crash recovery, offline GGUF inference, OIDC, Kubernetes, three-browser QA, benchmarks, native zkVM/AirZk, ecosystem connectors, signed provenance, disaster recovery, and the non-npm part of the SBOM (SB03).

## Ultimate 5.0 MAX RC6B/RC6C (part) — three-browser CI and official CycloneDX schema validation (26 December 2026)

### Three-browser smoke test (RC6B)

`tests/browser-smoke.mjs` drives the built static portal (`_site`) with Playwright in Chromium, Firefox and WebKit. For each engine it loads all eight routes at a 390×844 viewport and asserts: a non-empty title (the home page title names Hackasandbox), an `h1`, at least five links, no horizontal overflow wider than 4px, no page errors, and that an internal navigation link leads to a page with an `h1`.

A new `browsers` CI job installs the three engines (`npx playwright install --with-deps chromium firefox webkit`), builds the pages and runs the script. Chromium was also run locally (all 8 routes passed); Firefox and WebKit need system libraries this sandbox does not have (libgtk-3, libgtk-4, libXcursor, libgraphene), so their result is only from CI.

### Official CycloneDX 1.5 schema validation (RC6C)

The official CycloneDX 1.5 JSON Schema files (`bom-1.5.schema.json`, `spdx.schema.json`, `jsf-0.82.schema.json`) are vendored under `docs/schema/` with their source URLs, and `tests/sbom-schema.test.mjs` validates `docs/sbom.cdx.json` with Ajv against them. The custom `validateBom` in `scripts/sbom.mjs` stays because the official schema types `purl` and `bom-ref` as plain strings; the two checks complement each other. Two tests cover the valid BOM and malformed BOMs (missing `bomFormat`, bad component type, bad hash content).

### Checked

| Check | Result |
|---|---|
| JS/TS tests without a server | 155 tests: 143 passed, 12 PostgreSQL tests skipped |
| JS/TS tests with `SOVEREIGN_PG_URL` set | 155 passed, 0 skipped |
| `npm run lint` (whole repository, `--max-warnings 0`) | 0 problems |
| `node scripts/sbom.mjs --check` | current, 892 components, 1663 dependency edges |
| `node tests/browser-smoke.mjs chromium` (local) | 8 routes passed at 390×844 |
| `tsc --noEmit`, `npm run build`, Pages build/check, Python kit | passed |

### Still open

PostgreSQL runtime backend, rootless Docker isolation and crash recovery, offline GGUF inference, OIDC, Kubernetes, benchmarks, native zkVM/AirZk, ecosystem connectors, signed provenance, disaster recovery, and SB03 (non-npm dependency inventory).
## RC6D — qualification infrastructure and supply-chain remediation

Baseline RC6A `530a796f127f56ca4990469c6ce75f67a6d163ed`: GitHub Actions run
[51859078000](https://github.com/CodesbyFebin/HackAsandboX/actions/runs/51859078000)
build and PostgreSQL jobs passed; local Node 24.24.0 baseline reproduced 141 passed,
12 PostgreSQL integration tests skipped (no local PostgreSQL service), no failures.

Verified source defects addressed:

- SB03: replace regex-based lock parsing with YAML parsing, union dependency edges
  for peer contexts and include optional and direct dependencies. Add explicit
  CycloneDX bom-ref values and root graph; reject duplicate/dangling references.
  Validate with the actual CycloneDX 1.5 JSON schemas pinned at upstream commit
  `c320fc0f0b46873864927d9d5684eea7ba439728`, using local files only.
  The inventory includes npm, pinned GitHub Actions, vendored files, the
  Python standard-library self-host archive, dependency-free Node template and
  all eleven shipped source snapshots. A source inventory does not cover
  operator-supplied OS/container packages, browser binaries, GGUF weights or
  external service dependencies; deployment-specific BOMs remain necessary.
- Backup v3 seals artifact keys as well as signing keys. Require all four
  unique manifest roles and check names, exact bytes, pinned trust, key
  registry and authenticated artifact decryption in staging. Legacy v2
  restores remain supported; v2 backups exposed artifact keys to their holder.
  Operators must stop the service before restore; multi-file swap is not a
  power-loss-atomic installation transaction.
- Docker orphan recovery uses full container IDs, explicit inspection and
  immutable lease labels instead of the unsupported Docker ps until filter.
  An authenticated worker can query only a specific lease's liveness; recovery
  fails closed when the control plane is unavailable. Enforce rootless
  cgroup v2/systemd with CPU, memory and PID quota support, and unique attempt names.
- New qualification workflow runs three independent browser engines, actual
  rootless worker isolation and SIGKILL recovery, an isolated SQLite
  disaster-recovery workload, deterministic static portal archive comparison
  and repository-identity build attestation verification. Workflow results
  must be independently observed before these gates can be marked passed.

Local reproduction: `node scripts/qualification/recovery.mjs` deletes a
temporary source installation after taking a backup, restores it from backup,
checks all 50 receipts and 50 4096-byte artifacts, verifies the independently
saved checkpoint, and rejects a tampered key sidecar without changing the
restored data. The script emits measured timings and zero records lost for
this isolated workload, not a production SLA. No deployment or release.

## Ultimate 5.0 MAX RC6E (part) — OIDC ID-token verification and reproducible benchmarks (26 December 2026)

RC6D was re-verified first: commit 5719add with all nine CI checks green (pages workflow: build, postgres, browsers chromium/firefox/webkit; qualification workflow: rootless, recovery, provenance).

### OIDC authentication (RC6E)

`sovereign/oidc.mjs` verifies OIDC ID tokens as bearer credentials: RS256 and ES256 JWTs against a JWKS endpoint (fetched with a 5 s timeout, cached for five minutes, redirects refused). It rejects unknown algorithms (including `none`), a missing or ambiguous signing key, a bad signature, a wrong issuer or audience, an `azp` mismatch, expired, future-issued and not-yet-valid tokens, and a missing subject, with a 60-second clock skew.

`server()` accepts an optional `oidc: { issuer, audience, jwksUri }` configuration; the CLI reads `SOVEREIGN_OIDC_ISSUER`, `SOVEREIGN_OIDC_AUDIENCE` and `SOVEREIGN_OIDC_JWKS_URI`. A verified token becomes an operator principal with least privilege: scopes come from the `scope`/`scp` claim filtered to `read`, `write`, `approve` and `export` (default `read`), projects come from the `projects` claim (default none), and installation routes stay closed to it. Static installation tokens keep working.

Five tests in `sovereign/tests/oidc.test.mjs` cover both algorithms, every rejection path, JWKS caching and an unreachable key set, claim-to-principal mapping, and an HTTP server run with OIDC enabled (project confinement, scope denial, expired and foreign-key tokens refused).

### Reproducible benchmarks (RC6E)

`scripts/bench.mjs` measures control-plane operations on a temporary data directory and prints JSON (`hackasandbox.benchmark.v1`): task creation, claim + finish with a 4 KB artifact, artifact decryption, receipt verification, audit checkpoint and a sealed backup. The CI build job runs it with 100 tasks after the SBOM check. Numbers from this sandbox (Node 24.24.0, one CPU) are a baseline for the same machine, not a production SLA.

### Checked

| Check | Result |
|---|---|
| JS/TS tests without a server | 163 tests: 151 passed, 12 PostgreSQL tests skipped |
| `npm run lint` | 0 problems |
| `tsc --noEmit`, `npm run build`, Pages build/check, Python kit | passed |
| `node scripts/bench.mjs --tasks 100` | completed, JSON report printed |

### Still open

PostgreSQL runtime backend, offline GGUF inference, Kubernetes execution, native zkVM/AirZk, ecosystem connectors, WCAG accessibility qualification, adversarial security testing beyond the existing suites, and disaster-recovery qualification beyond the existing drill.

## Ultimate 5.0 MAX RC6E (part 2) — WCAG 2.2 AA audit and adversarial security suite (26 December 2026)

### Accessibility qualification

`tests/browser-smoke.mjs` now runs axe-core (`wcag2a`, `wcag2aa`, `wcag21aa`, `wcag22aa` rule sets) against all eight built portal routes in Chromium, Firefox and WebKit at 390×844 and fails on any violation. The audit runs in the same `browsers` CI job that already checks titles, headings, links, overflow and page errors. On this revision all eight routes report zero axe violations in Chromium (the three-browser result is from CI).

This is automated WCAG 2.2 AA coverage for the static portal, not a manual accessibility audit or a conformance claim.

### Adversarial security suite

`sovereign/tests/adversarial.test.mjs` adds eight attack-style tests against the control plane and its HTTP surface:

- task spec escalation attempts (mutable refs, path-shaped repositories, network access, unknown capabilities, out-of-range budgets) are refused;
- artifact names with traversal, separators, the AAD delimiter, NUL bytes or excess length are refused;
- oversized, duplicated or excess artifacts are refused;
- stale and replayed leases are fenced (wrong lease, double finish, wrong heartbeat);
- approvals are single-use, manifest-bound, nonce-checked and expiring;
- symlinked data directories and symlinked signing keys are refused;
- the HTTP surface refuses token confusion (worker token on operator routes and vice versa), cross-origin writes, missing tokens, prototype-pollution bodies, wrong field types and oversized bodies;
- evidence export is refused when stored bytes no longer match the manifest, without consuming the approval.

### Checked

| Check | Result |
|---|---|
| JS/TS tests without a server | 171 tests: 159 passed, 12 PostgreSQL tests skipped |
| `npm run lint` | 0 problems |
| `tsc --noEmit`, `npm run build`, Pages build/check, Python kit | passed |
| `node tests/browser-smoke.mjs chromium` | 8 routes: no axe WCAG 2.2 AA violations, no overflow, no page errors |
| `node scripts/sbom.mjs --check` | current, 922 components, 2156 edges |

### Still open

PostgreSQL runtime backend, offline GGUF inference, Kubernetes execution, native zkVM/AirZk, ecosystem connectors, manual accessibility review, and disaster-recovery qualification beyond the existing drill.

## Ultimate 5.0 MAX RC6E (part 3) — offline GGUF inference qualification (26 December 2026)

`scripts/qualification/gguf.mjs` runs a real CPU inference through a pinned llama.cpp build and a pinned GGUF file:

| Item | Value |
|---|---|
| llama.cpp | release `b13717`, `llama-b13717-bin-ubuntu-x64.tar.gz`, SHA-256 `913894b59a774649742eb0bb846e5e084fe16cefec3803824768a3c9ae0dad81` |
| Model | `bartowski/SmolLM2-135M-Instruct-GGUF` revision `09816acd5d99df7be770d85ea30822623dab342c`, `SmolLM2-135M-Instruct-Q4_K_M.gguf`, 105,454,432 bytes, SHA-256 `2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d` |
| Sampling | prompt "The capital of France is", 24 tokens, greedy, seed 42, one CPU thread |
| Result | output "The capital of France is Paris." on both runs (deterministic), 79.5 tokens/s, 869 ms and 620 ms wall time on this one-CPU sandbox |

The script verifies the model digest before loading and fails if the two greedy runs differ. A new `gguf` job in the qualification workflow downloads the same pinned artefacts, checks both SHA-256 digests and runs the script; the JSON report is uploaded as `gguf-qualification`. The script itself makes no network call.

This qualifies single-thread CPU inference of a 135M-parameter model. It does not qualify GPU inference, larger models, agent-mode containers, or the OpenCode/agent harness.
