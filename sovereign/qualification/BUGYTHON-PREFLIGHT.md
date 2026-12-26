# Independent Bugython preflight evidence verifier

This module is a **read-only qualification verifier**, not workload admission. It performs
Ed25519 verification over the exact Bugython v2 request and approval, verifies linkage,
actor separation and the historical validity window, and compares the tenant, catalog,
runtime Git SHA-1 and runtime public-key fingerprint against separately provisioned pins.
It hashes the supplied actual fixture bytes and re-derives the restricted requested
policy. It does not interpret SHA-256 fixture identity as a Git object identity.

The trusted public keys and catalog pin must come from an independently authenticated
configuration, not from the bundle being reviewed. The caller supplies a review time;
this is not a trusted timestamp service. A signature and a successful inspection do not
establish current MFA, scope approval, revocation, runtime attestation or single use.

The verifier never invokes a worker, stages files, issues credentials, or exposes a
network service. It always reports currentAuthorizationVerified, admissionEnabled and
executionEnabled as false. Existing generic workers continue to reject Bugython jobs.
Repeated inspection is legitimate for historical evidence and cannot be used for replay
admission; that future gate needs atomic durable online consumption and quarantine after
recovery, and real integrated containment tests.

Run node --test sovereign/qualification/bugython-preflight.test.mjs.
Bugython's separate tests/preflight_cross_repo.py exercises genuine Python-issued
receipts and exact catalog fixture bytes against this implementation. These are
evidence-contract checks only, not end-to-end runtime qualification.
