# Bugython integration v1 (RC21 foundation)

A dedicated read-only principal exposes only GET /v1/status/bugython and only
one explicitly configured project. Set SOVEREIGN_BUGYTHON_PROJECT to a project
starting with bugython-, and SOVEREIGN_BUGYTHON_TOKEN to a distinct random
secret (at least 32 characters). The server still binds to loopback.

The response contains task specifications, status and signed manifest metadata,
but no artifact content, lease secrets or approval nonces. It cannot submit,
approve, cancel or export jobs. Runtime trust keys returned by the service must
not be treated as independent trust anchors. Provision the public key separately.

The existing worker supports allowlisted Git repositories, but this integration
does not enable execution until tenant scope approval, policy enforcement and
worker qualification are implemented. The status endpoint explicitly reports
executionEnabled=false; no new scanning or command execution path is added.
