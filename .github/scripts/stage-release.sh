#!/usr/bin/env bash
set -euo pipefail
: "${RELEASE_BUCKET:?Set the private release candidate bucket}"
: "${GCP_PROJECT_ID:?Set the release project}"
[[ "$RELEASE_BUCKET" =~ ^[a-z0-9-]+$ ]]
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
[[ "$GITHUB_RUN_ID" =~ ^[0-9]+$ && "$GITHUB_RUN_ATTEMPT" =~ ^[0-9]+$ ]]

export RELEASE_OUTPUT
RELEASE_OUTPUT=$(mktemp -d "$RUNNER_TEMP/narrivoy-release.XXXXXX")
trap 'rm -f -- "$RELEASE_OUTPUT/Narrivoy.apk" "$RELEASE_OUTPUT/Narrivoy.aab" "$RELEASE_OUTPUT/manifest.json"; rmdir "$RELEASE_OUTPUT"' EXIT
cp android/app/build/outputs/apk/production/release/app-production-release.apk "$RELEASE_OUTPUT/Narrivoy.apk"
cp android/app/build/outputs/bundle/productionRelease/app-production-release.aab "$RELEASE_OUTPUT/Narrivoy.aab"
python3 - <<'PY'
import hashlib
import json
import os
from pathlib import Path

directory = Path(os.environ['RELEASE_OUTPUT'])
image = json.loads(Path('deploy/gcp/image.json').read_text())
files = {
    name: hashlib.sha256((directory / name).read_bytes()).hexdigest()
    for name in ('Narrivoy.apk', 'Narrivoy.aab')
}
manifest = {'commit': os.environ['GITHUB_SHA'],
            'image': image['image'], 'backend_source_sha256': image['source_sha256'],
            'android_sha256': files}
(directory / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
PY

prefix="gs://$RELEASE_BUCKET/candidates/$GITHUB_SHA/$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
for file in Narrivoy.apk Narrivoy.aab manifest.json; do
  gcloud storage cp --quiet --project="$GCP_PROJECT_ID" --if-generation-match=0 \
    --cache-control=private,no-store "$RELEASE_OUTPUT/$file" "$prefix/$file"
done
printf 'Release candidate staged in private storage for %s.\n' "$GITHUB_SHA"
