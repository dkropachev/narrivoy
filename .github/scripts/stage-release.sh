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
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
from urllib.error import HTTPError
from urllib.request import Request, urlopen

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

token = subprocess.check_output(['gcloud', 'auth', 'print-access-token', '--quiet',
                                 '--project=' + os.environ['GCP_PROJECT_ID']], text=True).strip()
attempt = f'{os.environ["GITHUB_RUN_ID"]}-{os.environ["GITHUB_RUN_ATTEMPT"]}'
base_url = f'https://storage.googleapis.com/{os.environ["RELEASE_BUCKET"]}/candidates/{manifest["commit"]}/{attempt}'
# Upload each exact object directly so the staging identity needs only create permission.
for name in (*files, 'manifest.json'):
    data = (directory / name).read_bytes()
    checksum = base64.b64encode(hashlib.md5(data, usedforsecurity=False).digest()).decode()
    headers = {'Authorization': 'Bearer ' + token, 'Cache-Control': 'private,no-store',
               'Content-MD5': checksum, 'x-goog-if-generation-match': '0',
               'Content-Type': 'application/json' if name == 'manifest.json' else 'application/octet-stream'}
    try:
        with urlopen(Request(f'{base_url}/{name}', data=data, method='PUT', headers=headers), timeout=120) as response:
            if response.status != 200:
                raise SystemExit(f'Cloud Storage returned HTTP {response.status} for {name}')
    except HTTPError as error:
        raise SystemExit(f'Could not stage {name}. Cloud Storage returned HTTP {error.code}.') from None
PY
printf 'Release candidate staged in private storage for %s.\n' "$GITHUB_SHA"
