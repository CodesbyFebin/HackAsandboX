#!/usr/bin/env bash
# Run only after the candidate archive was verified/extracted.
set -euo pipefail
cd "$(dirname "$0")/.."
node -e 'if(process.platform!=="linux"||process.arch!=="x64"||process.versions.node.split(".")[0]!=="24")process.exit(1)'
if [[ ! -d node_modules ]]; then
  python3 scripts/runtime_dependencies.py restore runtime/node_modules.tar.gz node_modules
fi
# Build locally: the framework generates fresh preview credentials, which must
# not be frozen into a reproducible public archive.
if [[ ! -f dist/server/wrangler.json ]]; then
  node scripts/run-framework.mjs build
fi
# No package registry installation, external targeting or workload worker.
exec node --import ./scripts/sites-env.mjs ./node_modules/wrangler/bin/wrangler.js dev --config dist/server/wrangler.json --local --persist-to .wrangler/state --ip 127.0.0.1 --inspector-port 0 "$@"
