# RC22 — Fail-closed Bugython execution boundary and scoped evidence bytes

The RC21 principal remains read-only and bound to exactly one configured `bugython-*` project.
`GET /v1/status/bugython` returns the existing signed-manifest metadata without artifact contents.
`GET /v1/evidence/bugython/:taskId` returns up to 500 KB of decrypted evidence bytes
for the **same project only**, through a separately provisioned bearer token and loopback-only service.
The Bugython backend must verify the bytes against the independently pinned Ed25519 manifest;
the untrusted UI never receives plaintext evidence. Operators must protect the
Bugython backend, process logs and token as sensitive data.

**Execution still disabled:** the generic `Control.claim()` excludes every `bugython-*`
project even if an operator creates a task. No new approval-to-claim route exists.
A future implementation must bind each exact workload, tenant, scope approval,
source object format, policy hash, bounded environment and signing identity
before any authorization to execute. Do not weaken this guard without independent tests.

The evidence bytes endpoint verifies storage decryption but does **not** prove that a worker
actually executed, that a host was isolated, or that the asserted outcome is true.
Tests use a deliberately seeded signed historical-fixture receipt, not a real workload.
Old signed manifests and historical key records remain unchanged.
