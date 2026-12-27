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
# Apply the committed schema before the workspace API is exposed. Keep the
# generated deployment config unchanged and never execute remote migrations.
node --input-type=module - <<'JS'
import {readFileSync,writeFileSync} from 'node:fs';
const config=JSON.parse(readFileSync('dist/server/wrangler.json','utf8'));
const bindings=(config.d1_databases??[]).filter(db=>db.binding==='DB');
if(bindings.length!==1)throw new Error('Expected exactly one local workspace DB binding');
bindings[0].migrations_dir='../../drizzle';
writeFileSync('dist/server/wrangler.local.json',JSON.stringify(config));
JS
node --import ./scripts/sites-env.mjs ./node_modules/wrangler/bin/wrangler.js d1 migrations apply DB \
  --local --config dist/server/wrangler.local.json --persist-to .wrangler/state
# No package registry installation, external targeting or workload worker.
exec node --import ./scripts/sites-env.mjs ./node_modules/wrangler/bin/wrangler.js dev --config dist/server/wrangler.json --local --persist-to .wrangler/state --ip 127.0.0.1 --inspector-port 0 "$@"
