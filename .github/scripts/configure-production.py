"""Materialize deployment configuration from GitHub environment variables."""
import json
import os
from pathlib import Path
import re


def main():
    required = ['GCP_PROJECT_ID', 'GCP_REGION', 'GCP_API_SERVICE', 'GCP_SQL_INSTANCE',
                'GCP_PACKAGE_BUCKET', 'GCP_ARTIFACT_REPOSITORY', 'GCP_SERVICE_ACCOUNT',
                'GCP_WORKLOAD_IDENTITY_PROVIDER', 'NARRIVOY_DEPLOY_CONFIG']
    missing = [key for key in required if not os.environ.get(key, '').strip()]
    if missing:
        raise SystemExit('Missing production environment variables: ' + ', '.join(missing))
    if not re.fullmatch(r'projects/\d+/locations/global/workloadIdentityPools/[\w-]+/providers/[\w-]+',
                        os.environ['GCP_WORKLOAD_IDENTITY_PROVIDER']):
        raise SystemExit('Invalid workload identity provider resource name')
    config = {'account': os.environ['GCP_SERVICE_ACCOUNT'],
              'project': os.environ['GCP_PROJECT_ID'], 'region': os.environ['GCP_REGION'],
              'service': os.environ['GCP_API_SERVICE'], 'sql_instance': os.environ['GCP_SQL_INSTANCE'],
              'bucket': os.environ['GCP_PACKAGE_BUCKET'],
              'repository': os.environ['GCP_ARTIFACT_REPOSITORY'], 'android_package': 'com.bluegrain.narrivoy'}
    if prefix := os.environ.get('GCP_RESOURCE_PREFIX', '').strip():
        config['resource_prefix'] = prefix
    path = Path(os.environ['NARRIVOY_DEPLOY_CONFIG'])
    # The file contains identifiers, never a key or a database credential.
    with open(path, 'w', opener=lambda name, flags: os.open(name, flags, 0o600)) as stream:
        json.dump(config, stream)


if __name__ == '__main__':
    main()
