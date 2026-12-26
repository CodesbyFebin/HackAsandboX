# HackaSandbox Sovereign OS — CodesByFebin

Your infrastructure. Private AI. Isolated execution. Verifiable outcomes.

This experimental service extends the existing hackathon portal with a private control plane. It is runnable software, not a hosted multi-tenant service. It adds no mandatory cloud account, Firebase dependency, paid API or billing integration.

## Capability ledger

| Capability | Current state |
|---|---|
| Mission console and HTTP API | Implemented; loopback, operator/worker tokens, no browser token persistence |
| Queue and task budgets | Implemented; SQLite WAL, atomic claims, four running slots, 100 active tasks |
| Leases | Implemented; 60-second renewable lease, absolute deadline, expired jobs fail closed |
| Evidence | Implemented; SHA-256 of submitted UTF-8 artifacts, Ed25519 signed manifest, trusted-key verifier |
| Approval | Implemented for evidence export only; exact manifest digest, five-minute expiry, single-use nonce |
| Audit | Implemented; local hash chain, not an externally anchored transparency log |
| OpenCode | Transport adapter implemented and fixture-tested; live model run not qualified |
| Workspace execution | Background offline test worker implemented; rootless Docker live qualification pending |
| Kubernetes | Offline Job planner and boundary manifest; not applied or cluster-tested |
| Business and source review | Local invoice/stock ledger and heuristic source review implemented; upstream MeTaBoss/MetaPen services not connected |
| WebLLM | Browser adapter and local asset serving implemented; operator must supply mirrored runtime/weights |
| Background inference | Existing local Ollama kit; not automatically connected to mission workers |
| STARK zkVM | Not connected; every evidence bundle says `not_generated` |
| PostgreSQL, OIDC, HA queue, object storage | Planned production migration |

## Run locally

Requires Node 24 (built-in SQLite and Ed25519). No npm install needed.

```sh
node --test sovereign/tests/*.test.mjs
# Run in a private shell; these values are not printed or saved by the service.
export SOVEREIGN_OPERATOR_TOKEN="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')"
export SOVEREIGN_WORKER_TOKEN="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')"
node sovereign/server.mjs
```

Open `http://127.0.0.1:8788`. Enter the operator token from your local secret manager. The console keeps it only in memory. Use `SOVEREIGN_DATA` for a private durable directory and `SOVEREIGN_PORT` to change the port. The service binds only to 127.0.0.1, checks Host and Origin, and emits no request bodies or tokens to logs. This release is a single trusted installation, not a tenant-isolation implementation. Tokens grant installation-wide roles. Do not expose it directly to the Internet.

## Exact task contract

POST `/v1/tasks` with the operator bearer token and JSON:

```json
{
  "project": "my-app",
  "repository": "owner/repository",
  "commit": "0123456789012345678901234567890123456789",
  "module": "coding",
  "prompt": "Fix the failing unit test and return a reviewable patch.",
  "capabilities": ["read", "edit", "test"],
  "network": "deny",
  "budgetSeconds": 300
}
```

The commit above illustrates the format; supply a real commit from your repository. This service validates the contract, not repository ownership or commit existence. An executor must independently enforce scope and verify the checkout. Security tasks additionally require `authorization`; a statement alone is not verified target authorization. No security scanner is invoked by this release.

| Endpoint | Role and behavior |
|---|---|
| GET `/v1/status` | Operator; tasks, integration ledger, signing public key |
| GET `/v1/tasks/:id` | Operator; persisted task and evidence |
| GET `/v1/audit` | Operator; local event chain |
| POST `/v1/worker/claim` | Worker; atomic claim, task and secret lease |
| POST `/v1/worker/tasks/:id/heartbeat` | Worker; `{lease}` renews within deadline |
| POST `/v1/worker/tasks/:id/finish` | Worker; `{lease,outcome,artifacts:[{name,content}]}` |
| POST `/v1/tasks/:id/approve` | Operator; `{decision,manifestDigest}` |
| POST `/v1/tasks/:id/export` | Operator; `{nonce,manifestDigest}` consumes approval |

Outcomes are `succeeded` or `failed`. Finish artifacts are bounded UTF-8 contents, not arbitrary filesystem paths; their hashes are computed server-side. Raw contents are now retained transactionally in the private SQLite database and included in approved exports. Treat database backups as sensitive. At most 20 unique artifacts and 500 KB total are accepted. No raw worker command API exists. Approval grants only `export-evidence`, never deployment or business mutation.

A worker must prepare an isolated checkout at the exact commit, enforce allowed capabilities, deadlines and egress independently, invoke the agent, collect patch/test outputs, submit the result and terminate. Heartbeat or transport timeout is not a process kill: the executor must kill its process group or Job. Expired leases fail closed and are not automatically retried, to avoid duplicate side effects. The five-second expiry sweep is active in the service entry point. Expired evidence-export approvals return to review, and operators can cancel pending missions. Legacy receipts from before artifact retention cannot recover their original contents; incomplete evidence exports now fail closed.

## OpenCode transport

`opencode.mjs` implements authenticated loopback `/session` and `/session/:id/message` requests with an explicit provider/model, bounded response and timeout, and redirects disabled. It does not install or configure OpenCode. Use a separate server per workspace, with a private local model and no external fallback. Set `OPENCODE_SERVER_PASSWORD`, preserve its default username `opencode`, and pin the tested OpenCode release yourself.

Example from an operator-managed worker:

```js
import { OpenCodeAdapter } from './sovereign/opencode.mjs';
const agent = new OpenCodeAdapter({
  url: 'http://127.0.0.1:4096',
  password: process.env.OPENCODE_SERVER_PASSWORD,
  providerID: 'local', // must match your installed server's provider
  modelID: process.env.LOCAL_CODING_MODEL
});
// Only after validating server config and enforcing workload egress:
const result = await agent.run(task.spec.prompt, {
  deadline: task.deadline,
  localOnlyConfirmed: true
});
```

The boolean records caller confirmation, not automatic privacy attestation. A localhost agent can still call external providers unless server configuration and network boundaries prohibit it. No live model call was made during validation. See the [OpenCode server contract](https://opencode.ai/docs/server/).

## Kubernetes boundary

`job.mjs` returns a Job document from a validated task and digest-pinned, operator-built worker image. It does not execute kubectl or provision anything. `k8s/boundaries.yaml` declares a restricted worker namespace, default-deny ingress/egress, resource quota and a Kata RuntimeClass mapped to explicitly labeled nodes.

Install and verify the CRI handler first; a RuntimeClass does not install Kata, select Firecracker automatically or create a zkVM. Verify that your CNI enforces NetworkPolicy. The offline Job has no API token, no credentials, a read-only root filesystem and a bounded emptyDir. It has no network access even to the control service or inference: an operator must stage source/models/task data and collect results out of band, or design a narrow authenticated bridge. The Job is an offline planning template, not the connected OpenCode worker. Do not relax it to unrestricted egress to make it run. Images and model assets must already be mirrored inside a private installation. See [RuntimeClass documentation](https://kubernetes.io/docs/concepts/containers/runtime-class/).

## Evidence verification and limits

Save the operator-approved export and securely provision the signing public key separately. Do not trust a key merely because it accompanies a receipt.

```sh
node sovereign/verify.mjs evidence.json trusted-public-key.pem
```

The verifier checks the manifest digest, Ed25519 signature and every included artifact byte count and SHA-256 against your trusted key. Missing, extra or altered artifacts fail verification. The signature attests what this control plane recorded from a credentialed worker, not that a command ran, a test passed, or a finding is correct. A compromised worker can lie. The local audit chain can detect inconsistent edits relative to a trusted checkpoint, but a host administrator can rewrite the entire chain. Store checkpoints externally for stronger tamper evidence.

No SNARK/STARK proof is generated. A future proving adapter must identify an exact program digest, public inputs, verifier version and tested assertion. Hashing command output is not a proof of execution. Kata isolation and zkVM computation proofs are separate mechanisms.

## Operations and qualification

Run under a supervised local service for restart, with a private durable volume. Back up the SQLite database with a consistent SQLite backup procedure and back up the signing key separately with restricted access. Test restore before relying on the service. Signing key rotation, multi-user authentication, encrypted artifact storage, PostgreSQL migration, monitoring, TLS ingress and disaster recovery remain qualification work. Do not run multiple service replicas against this SQLite file. Coordinate one service process per signing directory.

91 Sovereign tests cover task validation, scope statements, persistence, lease fencing, concurrency, approval mismatch/expiry/replay, artifact validation, signature tampering, job boundaries, HTTP roles, the OpenCode transport fixture, key rotation and revocation, signed audit checkpoints, sealed backup and trust-anchored restore, AAD-bound artifact encryption with key rotation and migration, transactional signing-key rotation, orphan container reconciliation, scoped project tokens and the PostgreSQL mirror (fenced snapshots, content verification, deletion reconciliation, guarded rollback). Fixtures test contracts, not live providers or cluster execution. Existing portal and Python kit checks remain separate. `node scripts/test-evidence.mjs --check` re-runs the suite and fails when these counts or the README counts disagree with the measured run.

## Integration sequence

1. Connect a dedicated offline repository worker to this lease contract and qualify process termination.
2. Verify local inference and OpenCode against a pinned server release in an isolated workspace.
3. Add MeTaBos transaction-scoped business approvals and MetaPen authorized-target adapters.
4. Add private artifact storage, OIDC identity and PostgreSQL-backed durable scheduling.
5. Add WebLLM with internally hosted model assets; background workers continue independently of the browser.
6. Add an independently tested selective computation prover.

Original code is covered by the repository MIT license. OpenCode, models and downstream tools retain their own licenses. This service does not bundle or rebrand their source.


## Background offline worker

`worker.mjs` connects the control service to bounded rootless Docker test runs. The operator provides a JSON mapping of repository identities to **trusted local Git mirrors** and a locally available digest-pinned Node image containing `/bin/sh`, `tar` and Node 24. No repository is cloned from a task-supplied URL. No image is pulled. Git symlinks and submodules are refused, source is capped at 500 files and a 6 MB archive, and only `node --test` executes. This worker supports coding tasks with the `test` capability, not arbitrary commands or AI edits.

```sh
export SOVEREIGN_REPOSITORIES=/private/operator/repositories.json
export SOVEREIGN_IMAGE=internal/node-worker@sha256:REPLACE_WITH_VERIFIED_IMAGE_DIGEST
# Same worker credential as the running control service, supplied through your secret manager.
node sovereign/worker.mjs
```

Example repositories file: `{"owner/repository":"/private/git/repository"}`. Do not point it at an untrusted Git configuration or allow agent code to modify that mirror. Prepare dependencies in the reviewed image if tests need them. The worker renews its lease, observes an absolute timeout, removes the named container on completion or cancellation and records failure without retrying side effects. The container receives no control token, model key, Docker socket or network. A worker crash can still leave an orphan container; the task lease fences its result, but host supervision and a container reaper remain required. Rootless containers share a kernel and are not Kata microVMs. Docker and kubectl were absent from the validation environment, so live isolation is not claimed.

## Business ledger and owned-source review

The console now provides a local business slice independent of the upstream MeTaBoss repository: set stock, draft an invoice in integer INR minor units, approve the exact immutable payload hash, then commit it with a five-minute nonce. Stock availability is rechecked and all line deductions plus invoice commit happen in one SQLite transaction. Replay, stale approval and insufficient stock fail. Expired invoice approvals can be reset for fresh review. This is not a tax, payment, GST or external communications integration.

Operator endpoints: GET `/v1/business`, POST `/v1/business/stock`, POST `/v1/business/invoices`, and POST `/v1/business/invoices/:id/{approve,commit,reset-approval}`. Draft body: `{customer,currency:"INR",lines:[{sku,quantity,unitPriceMinor}]}`. Approval takes `{payloadDigest}` from `payload_hash`; commit takes the returned approval nonce and digest. Credentials are installation-wide; production tenant separation is still unimplemented.

POST `/v1/security/review` accepts `{authorization:"owned-source-review",files:{"app.js":"source text"}}`. It returns deterministic private-key-marker, dynamic-eval and shell-execution review hints with source digest, filename and line. It does not execute input, contact targets, reveal matched secret contents or establish an exploitable vulnerability. Reports are not automatically signed or persisted as mission evidence; submit them as a task artifact if a signed bundle is needed. The upstream MetaPen service is not connected.

## Optional WebLLM setup

Mirror an audited, self-contained WebLLM ESM bundle as `webllm.mjs`, the chosen model's JSON/weight files and its compatible WASM into a dedicated public model-assets directory. Set `SOVEREIGN_WEBLLM_ASSETS` to that directory and `SOVEREIGN_WEBLLM_CONFIG` to a private JSON config file containing `{model_id,model:"/local-model/weights/",model_lib:"/local-model/model.wasm"}`. The console loads it only on a user click. The adapter validates same-origin paths; CSP blocks external connections and scripts. Audit nested model/tokenizer manifests for external references; browser policy will reject them rather than fall back.

The mirror is served without operator authentication so browser module/model requests do not receive the operator token. It must contain **only redistributable public model assets**, never private files, source repositories or runtime state. Symlink escapes are blocked. Use a loopback secure context with a WebGPU-capable browser. No model weights are bundled, downloaded or tested in this change. Browser inference ends when its tab closes; the background worker is independent. Documentation: https://webllm.mlc.ai/docs/user/basic_usage.html

## Audit follow-up

See `AUDIT.md` for exact checks and remaining qualification gaps. Legacy full-repository lint debt remains visible; the new Sovereign code has a strict zero-warning lint gate. Neither a signed receipt nor a local static review is labeled a zkVM execution proof.


## Builder and verification release

The independent `/builder` studio, workspace persistence, local-model chat and reviewed file proposals are implemented. Optional local payment verification is implemented without settlement. See root `RELEASE.md` for setup and the exact capabilities; upstream services and model/runtime qualification remain separate.

## RC1 hardening: identity scopes, key rotation, checkpoints, backup and orphan reaping

`server.mjs` accepts an optional `tokens` array beside the installation `operatorToken` and `workerToken`. Each extra token names a role, explicit scopes (`read`, `write`, `approve`, `export`, `worker`) and optionally the projects it may touch. A project-scoped token can create and read only its own projects' tasks and cannot use installation routes such as `/v1/workspaces`; an unscoped operator token keeps installation-wide access. Tokens shorter than 32 characters, duplicate tokens and unknown scopes are rejected at startup. This is scoped local authorization, not OIDC or tenant isolation.

Receipts now carry the `keyId` of the signing key. The trust registry (`keys.json` in the data directory) lists every key with `active`, `retired` or `revoked` status, and a key id must equal the SHA-256 fingerprint of its public key. `control.rotateKey()` archives the old private key, registers a new active key and retires the old one; receipts from a retired key still verify, and `control.revokeKey(keyId)` makes verification fail for that key. The active key cannot be revoked until a new key is rotated in. `sovereign/verify.mjs` accepts a PEM public key or a registry JSON file. `verifyReceipt(receipt, registry)` fails closed for unknown, mismatched or revoked keys.

`control.checkpoint()` signs the current audit head (`seq`, `hash`, `at`, `keyId`); `control.verifyCheckpoint(checkpoint, registry)` re-computes the whole audit chain and rejects a rewritten chain, an altered checkpoint, an unknown or revoked key and a checkpoint ahead of the chain. Store checkpoints outside the host to detect a full local rewrite. Routes: GET `/v1/keys`, POST `/v1/keys/rotate`, POST `/v1/keys/revoke`, GET `/v1/audit/checkpoint`, POST `/v1/audit/verify`.

Backup and restore use SQLite `VACUUM INTO`, a signed manifest and an external trust anchor (RC2):

```sh
export SOVEREIGN_BACKUP_PASSPHRASE='at least 12 characters from your secret manager'
node sovereign/backup.mjs backup sovereign/data /private/backups/sovereign-$(date +%F).sqlite
node sovereign/backup.mjs verify /private/backups/sovereign-$(date +%F).sqlite.manifest.json --trusted /private/keys/operator-public.pem
node sovereign/backup.mjs restore /private/backups/sovereign-$(date +%F).sqlite.manifest.json sovereign/data --trusted /private/keys/operator-public.pem --force
```

The manifest is signed by the source control key, but verification never uses the key carried inside the backup: `--trusted` must name a public key or trust registry obtained elsewhere, and the manifest key id must match it and must not be revoked. The signing key is sealed with scrypt and AES-256-GCM under the passphrase and is never written in clear text; restore refuses a missing or wrong passphrase. A backup always carries the trust registry and the artifact key. Restore copies the backup into a staging directory, checks integrity, audit-chain continuity, the audit head, row counts and the registry fingerprints there, and only then swaps the files into place (rolling back on error). Restoring over an existing database needs `--force`.

Worker containers are labelled `hackasandbox.owner=sovereign-os`, `hackasandbox.task` and `hackasandbox.worker`. At start-up and after a failed attempt, the worker removes containers carrying the owner label that are older than the 120-minute orphan grace period (task budgets cap at 60 minutes), covering a worker killed before its own cleanup. This is host-side reconciliation, not a qualification of live Docker isolation.

RC1 also renames the package to `hackasandbox-sovereign-os` version `5.0.0-rc.1`, adds `npm test`, `npm run test:portal`, `npm run test:sovereign`, `npm run typecheck` and `npm run test:evidence`, and records measured counts in `docs/test-evidence.json`. `node scripts/test-evidence.mjs --check` re-runs the suite and fails when the README, this file or `docs/wiki/AUDIT.md` disagree with the measured counts.

## RC3: encryption lifecycle, key lifecycle and strict registry validation

Artifact ciphertext is now AES-256-GCM with additional authenticated data binding the task id, the file name and the artifact key id (`enc:v2:<keyId>:<iv>:<tag>:<ciphertext>`), so a ciphertext copied to another task or file name fails authentication. Plaintext rows and RC2 `enc:v1:` rows are rejected on read and converted by `control.migrateArtifacts()`, which runs automatically when the control plane opens; a row that is still unencrypted raises 409 instead of being returned.

Artifact keys live in a versioned registry (`artifact-keys.json`, mode 0600, exactly one active key; an RC2 `artifact.key` file is imported on first open). `control.rotateArtifactKey()` adds a new active key, retires the previous one, and re-encrypts every row in one SQLite transaction, so an interrupted rotation leaves rows readable under the retired key. Route: POST `/v1/artifact-keys/rotate` (installation token only).

Signing-key rotation is a two-phase swap: `signing.pem.next` and `keys.json.next` are both written before either is renamed. On start-up, `recoverKeyState()` rolls forward when the staged registry exists and discards a staged key that was never committed, so an interrupted rotation cannot leave the key and the registry disagreeing. Retired private keys are no longer archived; any `retired-*.pem` file found in the data directory is deleted at start-up.

The trust registry is validated strictly on every load: schema `hackasandbox.trust.v1`, statuses limited to `active`, `retired` and `revoked`, at most one active key, a retirement or revocation timestamp on retired and revoked keys, and a key id that must match the public key fingerprint. Key ids now carry the full SHA-256 fingerprint (`ed25519:` + 64 hex); RC1/RC2 short ids (24 characters) still resolve for existing entries and receipts.

RC6B v3 backups seal the entire versioned artifact-key registry under the backup passphrase (`.artifact-keys.enc.json`), in addition to sealing the signing key. Restore accepts historical v2 backups, but those backups contain cleartext artifact key material: protect them and replace them with fresh v3 backups. Quiesce the control plane before backup/restore and keep the independent trust anchor and passphrase separate from the backup.
