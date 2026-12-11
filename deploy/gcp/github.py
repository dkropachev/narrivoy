#!/usr/bin/env python3
"""Configure GitHub production federation using the local project owner's identity."""
import argparse
import json
from pathlib import Path
import subprocess
import tempfile
import time

import manage


def gh(*args, data=None):
    return subprocess.check_output(['gh', *args], input=data).decode().strip()


def api(path, method='GET', payload=None):
    args = ['api', '--method', method, path]
    if payload is not None:
        args += ['--input', '-']
    value = gh(*args, data=json.dumps(payload).encode() if payload is not None else None)
    return json.loads(value) if value else None


def setup(repo):
    manage.configure()
    metadata = api('repos/' + repo)
    number = str(metadata['id'])
    owner_id = str(metadata['owner']['id'])
    config = manage.CONFIG
    manage.gc('services', 'enable', 'iamcredentials.googleapis.com', 'sts.googleapis.com')
    pool, provider, identity = 'narrivoy-github', 'github-prod', 'narrivoy-deploy'
    manage.ensure_listed(['iam', 'workload-identity-pools', 'list', '--location=global'], 'name',
                        f'projects/{config["project_number"]}/locations/global/workloadIdentityPools/{pool}',
                        ['iam', 'workload-identity-pools', 'create', pool, '--location=global',
                         '--display-name=Narrivoy GitHub production'])
    name = f'projects/{config["project_number"]}/locations/global/workloadIdentityPools/{pool}/providers/{provider}'
    condition = (f"assertion.repository_id == '{number}' && assertion.repository_owner_id == '{owner_id}'"
                 " && assertion.ref == 'refs/heads/prod'"
                 f" && assertion.workflow_ref == '{repo}/.github/workflows/deploy-prod.yml@refs/heads/prod'")
    # Pool creation can take a few seconds to reach the provider API. A failed
    # read is retried, never treated as evidence that the provider is absent.
    for attempt in range(6):
        try:
            providers = manage.query('iam', 'workload-identity-pools', 'providers', 'list',
                                     '--workload-identity-pool=' + pool, '--location=global')
            break
        except subprocess.CalledProcessError:
            if attempt == 5:
                raise
            time.sleep(5)
    exists = any(item['name'] == name for item in providers)
    manage.gc('iam', 'workload-identity-pools', 'providers', 'update-oidc' if exists else 'create-oidc',
              provider, '--workload-identity-pool=' + pool, '--location=global',
              '--issuer-uri=https://token.actions.githubusercontent.com',
              '--attribute-mapping=google.subject=assertion.sub,attribute.repository_id=assertion.repository_id',
              '--attribute-condition=' + condition)
    account = manage.email(identity)
    manage.ensure_listed(['iam', 'service-accounts', 'list'], 'email', account,
                        ['iam', 'service-accounts', 'create', identity, '--display-name=Narrivoy GitHub deployer'])
    principal = (f'principalSet://iam.googleapis.com/projects/{config["project_number"]}/locations/global/'
                 f'workloadIdentityPools/{pool}/attribute.repository_id/{number}')
    manage.gc('iam', 'service-accounts', 'add-iam-policy-binding', account,
              '--member=' + principal, '--role=roles/iam.workloadIdentityUser', '--format=none')
    manage.gc('projects', 'add-iam-policy-binding', config['project'],
              '--member=serviceAccount:' + account, '--role=roles/run.developer', '--condition=None', '--format=none')
    manage.gc('artifacts', 'repositories', 'add-iam-policy-binding', config['repository'],
              '--location=' + config['region'], '--member=serviceAccount:' + account,
              '--role=roles/artifactregistry.writer', '--format=none')
    for runtime in ['faro-api', 'faro-jobs']:
        manage.gc('iam', 'service-accounts', 'add-iam-policy-binding', manage.email(runtime),
                  '--member=serviceAccount:' + account, '--role=roles/iam.serviceAccountUser', '--format=none')
    environment = f'repos/{repo}/environments/production'
    api(environment, 'PUT', {'deployment_branch_policy': {'protected_branches': False, 'custom_branch_policies': True}})
    policies = api(environment + '/deployment-branch-policies')['branch_policies']
    if not any(policy['name'] == 'prod' for policy in policies):
        api(environment + '/deployment-branch-policies', 'POST', {'name': 'prod', 'type': 'branch'})
    variables = {'GCP_PROJECT_ID': config['project'], 'GCP_REGION': config['region'],
                 'GCP_API_SERVICE': config['service'], 'GCP_SQL_INSTANCE': config['sql_instance'],
                 'GCP_PACKAGE_BUCKET': config['bucket'], 'GCP_ARTIFACT_REPOSITORY': config['repository'],
                 'GCP_SERVICE_ACCOUNT': account, 'GCP_WORKLOAD_IDENTITY_PROVIDER': name}
    with tempfile.TemporaryDirectory(prefix='narrivoy-github-') as directory:
        path = Path(directory) / 'variables.env'
        path.write_text(''.join(f'{key}={value}\n' for key, value in variables.items()))
        path.chmod(0o600)
        gh('variable', 'set', '--repo', repo, '--env', 'production', '--env-file', str(path))
    print('Production OIDC is restricted to the repository ID, owner ID, prod ref and deployment workflow.')
    print('No Google key, personal account credential, database password or billing account was stored in GitHub.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True, help='GitHub owner/repository')
    args = parser.parse_args()
    setup(args.repo)
