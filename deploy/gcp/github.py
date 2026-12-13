#!/usr/bin/env python3
"""Configure GitHub production federation using the local project owner's identity."""
import argparse
import base64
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


def federate(repo, branch, workflow, pool, provider, identity, *, dispatch_only=False):
    metadata = api('repos/' + repo)
    number = str(metadata['id'])
    owner_id = str(metadata['owner']['id'])
    config = manage.CONFIG
    manage.gc('services', 'enable', 'iamcredentials.googleapis.com', 'sts.googleapis.com')
    manage.ensure_listed(['iam', 'workload-identity-pools', 'list', '--location=global'], 'name',
                        f'projects/{config["project_number"]}/locations/global/workloadIdentityPools/{pool}',
                        ['iam', 'workload-identity-pools', 'create', pool, '--location=global',
                         '--display-name=' + pool])
    name = f'projects/{config["project_number"]}/locations/global/workloadIdentityPools/{pool}/providers/{provider}'
    condition = (f"assertion.repository_id == '{number}' && assertion.repository_owner_id == '{owner_id}'"
                 f" && assertion.ref == 'refs/heads/{branch}'"
                 f" && assertion.workflow_ref == '{repo}/.github/workflows/{workflow}@refs/heads/{branch}'")
    if dispatch_only:
        condition += " && assertion.event_name == 'workflow_dispatch'"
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
                        ['iam', 'service-accounts', 'create', identity, '--display-name=' + identity])
    principal = (f'principalSet://iam.googleapis.com/projects/{config["project_number"]}/locations/global/'
                 f'workloadIdentityPools/{pool}/attribute.repository_id/{number}')
    manage.gc('iam', 'service-accounts', 'add-iam-policy-binding', account,
              '--member=' + principal, '--role=roles/iam.workloadIdentityUser', '--format=none')
    return account, name


def github_environment(repo, environment, branch, variables):
    path_prefix = f'repos/{repo}/environments/{environment}'
    api(path_prefix, 'PUT', {'deployment_branch_policy': {'protected_branches': False, 'custom_branch_policies': True}})
    policies = api(path_prefix + '/deployment-branch-policies')['branch_policies']
    if not any(policy['name'] == branch and policy.get('type', 'branch') == 'branch' for policy in policies):
        api(path_prefix + '/deployment-branch-policies', 'POST', {'name': branch, 'type': 'branch'})
    if any(policy['name'] != branch or policy.get('type', 'branch') != 'branch' for policy in policies):
        raise RuntimeError(f'Remove unexpected ref policies from the {environment} environment before releasing')
    with tempfile.TemporaryDirectory(prefix='narrivoy-github-') as directory:
        path = Path(directory) / 'variables.env'
        path.write_text(''.join(f'{key}={value}\n' for key, value in variables.items()))
        path.chmod(0o600)
        gh('variable', 'set', '--repo', repo, '--env', environment, '--env-file', str(path))


def deploy_variables(account, provider, repository):
    config = manage.CONFIG
    variables = {'GCP_PROJECT_ID': config['project'], 'GCP_REGION': config['region'],
            'GCP_API_SERVICE': config['service'], 'GCP_SQL_INSTANCE': config['sql_instance'],
            'GCP_PACKAGE_BUCKET': config['bucket'], 'GCP_ARTIFACT_REPOSITORY': repository,
            'GCP_SERVICE_ACCOUNT': account, 'GCP_WORKLOAD_IDENTITY_PROVIDER': provider}
    variables['GCP_RESOURCE_PREFIX'] = manage.resource_name('api').removesuffix('-api')
    return variables


def setup(repo):
    manage.configure()
    config = manage.CONFIG
    account, provider = federate(repo, 'prod', 'deploy-prod.yml', 'narrivoy-github', 'github-prod', 'narrivoy-deploy')
    manage.gc('projects', 'add-iam-policy-binding', config['project'],
              '--member=serviceAccount:' + account, '--role=roles/run.developer', '--condition=None', '--format=none')
    manage.gc('artifacts', 'repositories', 'add-iam-policy-binding', config['repository'],
              '--location=' + config['region'], '--member=serviceAccount:' + account,
              '--role=roles/artifactregistry.writer', '--format=none')
    for runtime in ('api', 'jobs'):
        manage.gc('iam', 'service-accounts', 'add-iam-policy-binding', manage.email(manage.resource_name(runtime)),
                  '--member=serviceAccount:' + account, '--role=roles/iam.serviceAccountUser', '--format=none')
    github_environment(repo, 'production', 'prod', deploy_variables(account, provider, config['repository']))
    print('Production OIDC is restricted to the repository ID, owner ID, prod ref and deployment workflow.')
    print('No Google key, personal account credential, database password or billing account was stored in GitHub.')


def setup_release(repo):
    manage.configure()
    config = manage.CONFIG
    signing = Path.home() / '.config/narrivoy/android'
    keystore = signing / 'play-upload.p12'
    password = signing / 'play-upload.password'
    if any(path.stat().st_mode & 0o077 for path in (signing, keystore, password)):
        raise RuntimeError('The signing directory and files must be private to the local account')
    client_id = config['google_web_client_id']
    repository = 'release-candidates'
    bucket = f'{config["project"]}-{config["project_number"]}-releases'
    bucket_url = 'gs://' + bucket
    environment = 'release-preparation'
    # A separate pool keeps main-branch tokens from impersonating the production deployer.
    account, provider = federate(repo, 'main', 'prepare-release.yml', 'narrivoy-release', 'github-release',
                                 'narrivoy-release', dispatch_only=True)
    manage.ensure_listed(['artifacts', 'repositories', 'list', '--location=' + manage.REGION], 'name',
                         f'projects/{manage.PROJECT}/locations/{manage.REGION}/repositories/{repository}',
                         ['artifacts', 'repositories', 'create', repository, '--location=' + manage.REGION,
                          '--repository-format=docker', '--description=Narrivoy private release candidates'])
    manage.ensure_listed(['storage', 'buckets', 'list'], 'name', bucket,
                         ['storage', 'buckets', 'create', bucket_url, '--location=' + manage.REGION,
                          '--uniform-bucket-level-access', '--public-access-prevention'])
    manage.gc('storage', 'buckets', 'update', bucket_url, '--uniform-bucket-level-access', '--public-access-prevention')
    for resource in (manage.query('artifacts', 'repositories', 'get-iam-policy', repository, '--location=' + manage.REGION),
                     manage.query('storage', 'buckets', 'get-iam-policy', bucket_url),
                     manage.query('projects', 'get-iam-policy', manage.PROJECT)):
        if any(set(role['members']) & {'allUsers', 'allAuthenticatedUsers'} for role in resource.get('bindings', [])):
            raise RuntimeError('Release storage or registry has a public IAM binding')
    manage.gc('artifacts', 'repositories', 'add-iam-policy-binding', repository,
              '--location=' + manage.REGION, '--member=serviceAccount:' + account,
              '--role=roles/artifactregistry.writer', '--format=none')
    manage.gc('storage', 'buckets', 'add-iam-policy-binding', bucket_url,
              '--member=serviceAccount:' + account, '--role=roles/storage.objectCreator', '--format=none')
    variables = deploy_variables(account, provider, repository)
    variables.update(RELEASE_BUCKET=bucket, GOOGLE_WEB_CLIENT_ID=client_id,
                     BACKEND_URL=f'https://{config["service"]}-{config["project_number"]}.{manage.REGION}.run.app',
                     ANDROID_UPLOAD_KEY_ALIAS='narrivoy-upload')
    github_environment(repo, environment, 'main', variables)
    for name, value in [('ANDROID_UPLOAD_KEYSTORE_BASE64', base64.b64encode(keystore.read_bytes())),
                        ('ANDROID_UPLOAD_PASSWORD', password.read_bytes().strip())]:
        gh('secret', 'set', name, '--repo', repo, '--env', environment, data=value)
    print('Release preparation uses a main-only GitHub environment and private candidate storage.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True, help='GitHub owner/repository')
    parser.add_argument('--release-preparation', action='store_true', help='Configure private candidate staging and Android signing')
    args = parser.parse_args()
    (setup_release if args.release_preparation else setup)(args.repo)
