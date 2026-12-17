#!/usr/bin/env python3
"""Explicit-account Google Cloud preparation, image build, release and publication."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import urllib.error
import urllib.parse

ROOT = Path(__file__).resolve().parents[2]
CONFIG = {}
BASE = []
REGION = PROJECT = BUCKET = ''
IMAGE_FILE = Path(__file__).with_name('image.json')


def configure():
    global CONFIG, BASE, REGION, PROJECT, BUCKET
    path = Path(os.environ.get('NARRIVOY_DEPLOY_CONFIG', Path(__file__).with_name('config.json')))
    if not path.is_file():
        raise RuntimeError('Copy deploy/gcp/config.example.json to ignored config.json and fill in your account/project, or set NARRIVOY_DEPLOY_CONFIG')
    CONFIG = json.loads(path.read_text())
    for key in ['account', 'project', 'region', 'service', 'sql_instance', 'bucket', 'repository', 'android_package']:
        if not isinstance(CONFIG.get(key), str) or not CONFIG[key].strip():
            raise RuntimeError('Missing deployment setting: ' + key)
    resource_name('api')
    BASE = ['gcloud', '--account=' + CONFIG['account'], '--project=' + CONFIG['project'], '--quiet']
    REGION, PROJECT = CONFIG['region'], CONFIG['project']
    BUCKET = 'gs://' + CONFIG['bucket']


def run(args, capture=False, data=None):
    result = subprocess.run([str(a) for a in args], cwd=ROOT, input=data,
                            stdout=subprocess.PIPE if capture else None, check=True)
    return result.stdout.decode().strip() if capture else None


def gc(*args, capture=False, data=None):
    return run(BASE + list(args), capture, data)


def query(*args):
    return json.loads(gc(*args, '--format=json', capture=True))


def ensure_listed(list_args, key, value, create_args):
    # A failed list is an error, never evidence that a resource is absent.
    if not any(item.get(key) == value for item in query(*list_args)):
        gc(*create_args)


def resource_name(suffix):
    # Existing installations can keep the names used by their configured API service.
    prefix = CONFIG.get('resource_prefix', CONFIG['service'].removesuffix('-api'))
    if not isinstance(prefix, str) or not re.fullmatch(r'[a-z][a-z0-9-]*[a-z0-9]', prefix):
        raise RuntimeError('Invalid cloud resource_prefix in deployment configuration')
    return prefix + '-' + suffix


def email(name):
    return f'{name}@{PROJECT}.iam.gserviceaccount.com'


def prepare():
    project = query('projects', 'describe', PROJECT)
    if project.get('parent'):
        raise RuntimeError('Expected a separate project outside an organization')
    owners = query('projects', 'get-iam-policy', PROJECT)['bindings']
    if not any(b['role'] == 'roles/owner' and 'user:' + CONFIG['account'] in b['members'] for b in owners):
        raise RuntimeError('The selected personal account must own the project')
    billing = query('billing', 'projects', 'describe', PROJECT)
    expected = 'billingAccounts/' + CONFIG['billing_account']
    if billing.get('billingAccountName') not in ('', None, expected):
        raise RuntimeError('Project is linked to a different billing account')
    if not billing.get('billingEnabled'):
        gc('billing', 'projects', 'link', PROJECT, '--billing-account=' + CONFIG['billing_account'])
    gc('services', 'enable', 'run.googleapis.com', 'sqladmin.googleapis.com',
       'artifactregistry.googleapis.com', 'secretmanager.googleapis.com',
       'storage.googleapis.com', 'pubsub.googleapis.com', 'cloudscheduler.googleapis.com',
       'androidpublisher.googleapis.com', 'iam.googleapis.com', 'cloudresourcemanager.googleapis.com')
    ensure_listed(['artifacts', 'repositories', 'list', '--location=' + REGION], 'name',
                  f'projects/{PROJECT}/locations/{REGION}/repositories/{CONFIG["repository"]}',
                  ['artifacts', 'repositories', 'create', CONFIG['repository'], '--location=' + REGION,
                   '--repository-format=docker', '--description=Narrivoy reader API images'])
    buckets = query('storage', 'buckets', 'list')
    if not any(b.get('name') == CONFIG['bucket'] for b in buckets):
        gc('storage', 'buckets', 'create', BUCKET, '--location=' + REGION,
           '--uniform-bucket-level-access', '--public-access-prevention')
    gc('storage', 'buckets', 'update', BUCKET, '--versioning', '--public-access-prevention')
    for name in [resource_name('api'), resource_name('jobs'), resource_name('push'), resource_name('scheduler')]:
        ensure_listed(['iam', 'service-accounts', 'list'], 'email', email(name),
                      ['iam', 'service-accounts', 'create', name, '--display-name=' + name])
    for name in [resource_name('api'), resource_name('jobs')]:
        gc('projects', 'add-iam-policy-binding', PROJECT, '--member=serviceAccount:' + email(name),
           '--role=roles/cloudsql.client', '--condition=None', '--format=none')
        gc('storage', 'buckets', 'add-iam-policy-binding', BUCKET,
           '--member=serviceAccount:' + email(name), '--role=roles/storage.objectViewer', '--format=none')
    # No database, Cloud Run service or recurring job is created by prepare.
    print('Cloud Run prerequisites ready in', PROJECT)


def source_hash():
    files = [ROOT / name for name in ['Dockerfile', '.dockerignore', 'Cargo.toml', 'Cargo.lock',
                                      'rust-toolchain.toml', 'server/schema.sql']]
    files += [p for p in (ROOT / 'server' / 'src').glob('*.rs') if p.name != 'tests.rs']
    files += [p for p in (ROOT / 'generation' / 'admin').iterdir() if p.suffix in
              {'.css', '.html', '.js', '.png', '.webmanifest', '.woff2', '.txt'} and p.is_file()]
    digest = hashlib.sha256()
    for path in sorted(files):
        digest.update(str(path.relative_to(ROOT)).encode() + b'\0' + path.read_bytes() + b'\0')
    return digest.hexdigest()


def image():
    engine = shutil.which('podman') or shutil.which('docker')
    if not engine:
        raise RuntimeError('Install Podman or Docker to build the reader image')
    tag = source_hash()
    registry = REGION + '-docker.pkg.dev'
    name = f'{registry}/{PROJECT}/{CONFIG["repository"]}/api:{tag[:20]}'
    run([engine, 'build', '--platform=linux/amd64', '-t', name, '.'])
    # A throwaway registry auth file avoids changing the user's Docker configuration.
    token = gc('auth', 'print-access-token', capture=True)
    with tempfile.TemporaryDirectory(prefix='narrivoy-registry-') as directory:
        auth = Path(directory) / 'auth.json'
        env = dict(os.environ, REGISTRY_AUTH_FILE=str(auth))
        if Path(engine).name == 'podman':
            subprocess.run([engine, 'login', '--authfile', str(auth), '--username=oauth2accesstoken',
                            '--password-stdin', registry], input=token.encode(), check=True)
            subprocess.run([engine, 'push', '--authfile', str(auth), name], check=True)
        else:
            env['DOCKER_CONFIG'] = directory
            subprocess.run([engine, 'login', '--username=oauth2accesstoken', '--password-stdin', registry],
                           input=token.encode(), env=env, check=True)
            subprocess.run([engine, 'push', name], env=env, check=True)
    digest = gc('artifacts', 'docker', 'images', 'describe', name,
                '--format=value(image_summary.digest)', capture=True)
    if not re.fullmatch(r'sha256:[a-f0-9]{64}', digest):
        raise RuntimeError('Registry did not return an image digest')
    pinned = name.split(':')[0] + '@' + digest
    IMAGE_FILE.write_text(json.dumps({'image': pinned, 'source_sha256': tag}, indent=2) + '\n')
    print('Prepared image:', pinned)


def password_secret():
    name = resource_name('db-password')
    secret_path = f'projects/{CONFIG["project_number"]}/secrets/{name}'
    secrets = query('secrets', 'list')
    existing = any(s['name'] == secret_path for s in secrets)
    if not existing:
        gc('secrets', 'create', name, '--replication-policy=automatic')
    versions = query('secrets', 'versions', 'list', name)
    active = [v for v in versions if v['state'] == 'ENABLED']
    if not active:
        # Password goes through stdin and Secret Manager; never through logs or command arguments.
        import secrets as random_secrets
        gc('secrets', 'versions', 'add', name, '--data-file=-', '--format=none',
           data=random_secrets.token_urlsafe(36).encode())
        active = [v for v in query('secrets', 'versions', 'list', name) if v['state'] == 'ENABLED']
    version = str(max(int(v['name'].split('/')[-1]) for v in active))
    for identity in [resource_name('api'), resource_name('jobs')]:
        gc('secrets', 'add-iam-policy-binding', name, '--member=serviceAccount:' + email(identity),
           '--role=roles/secretmanager.secretAccessor', '--format=none')
    return name, version


def database():
    sql = CONFIG['sql_instance']
    ensure_listed(['sql', 'instances', 'list'], 'name', sql,
                  ['sql', 'instances', 'create', sql, '--database-version=POSTGRES_17',
                   '--edition=ENTERPRISE', '--tier=db-f1-micro', '--region=' + REGION,
                   '--availability-type=zonal', '--storage-size=10GB', '--storage-auto-increase',
                   '--backup-start-time=06:00',
                   '--enable-point-in-time-recovery', '--retained-backups-count=7',
                   '--retained-transaction-log-days=7', '--deletion-protection',
                   '--connector-enforcement=REQUIRED'])
    secret_name, version = password_secret()
    ensure_listed(['sql', 'databases', 'list', '--instance=' + sql], 'name', 'books',
                  ['sql', 'databases', 'create', 'books', '--instance=' + sql])
    if not any(user['name'] == 'books' for user in query('sql', 'users', 'list', '--instance=' + sql)):
        password = gc('secrets', 'versions', 'access', version, '--secret=' + secret_name, capture=True)
        create_database_user(sql, password)
    print('Cloud SQL database ready in', PROJECT)
    return secret_name, version


def create_database_user(instance, password):
    project_path = urllib.parse.quote(PROJECT, safe='')
    instance_path = urllib.parse.quote(instance, safe='')
    token = gc('auth', 'print-access-token', capture=True)
    request = urllib.request.Request(
        f'https://sqladmin.googleapis.com/v1/projects/{project_path}/instances/{instance_path}/users',
        method='POST', data=json.dumps({'name': 'books', 'password': password}).encode(),
        headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            operation = json.load(response)
    except urllib.error.HTTPError as error:
        raise RuntimeError(f'Cloud SQL user creation returned HTTP {error.code}') from None
    gc('sql', 'operations', 'wait', operation['name'])


def job_runtime(image, command):
    return ('--image=' + image, '--command=/usr/local/bin/narrivoy-api', '--args=' + command)


def deploy(client_id):
    if not re.fullmatch(r'[A-Za-z0-9_-]+\.apps\.googleusercontent\.com', client_id or ''):
        raise RuntimeError('Supply --google-client-id with the Google OAuth web client ID')
    privacy_contact = CONFIG.get('privacy_contact_email', '')
    if not valid_privacy_contact(privacy_contact):
        raise RuntimeError('Set privacy_contact_email in the private deployment config to a public support inbox')
    prepared = json.loads(IMAGE_FILE.read_text())
    if prepared['source_sha256'] != source_hash():
        raise RuntimeError('Backend inputs changed; run the image stage again')
    pinned = prepared['image']
    secret_name, version = database()
    connection = f'{PROJECT}:{REGION}:{CONFIG["sql_instance"]}'
    env = f'INSTANCE_CONNECTION_NAME={connection},DB_USER=books,DB_NAME=books,PACKAGE_BUCKET={CONFIG["bucket"]},ANDROID_PACKAGE={CONFIG["android_package"]}'
    secrets_flag = f'DB_PASSWORD={secret_name}:{version}'
    for command in ('migrate', 'publish', 'reconcile'):
        name = resource_name(command)
        exists = any(job['metadata']['name'] == name for job in query('run', 'jobs', 'list', '--region=' + REGION))
        gc('run', 'jobs', 'update' if exists else 'create', name, '--region=' + REGION,
           *job_runtime(pinned, command), '--service-account=' + email(resource_name('jobs')),
           '--set-env-vars=' + env,
           '--set-secrets=' + secrets_flag, '--set-cloudsql-instances=' + connection,
           '--memory=2Gi' if command == 'publish' else '--memory=512Mi', '--cpu=1',
           '--tasks=1', '--parallelism=1', '--max-retries=1', '--task-timeout=1800s')
    gc('run', 'jobs', 'execute', resource_name('migrate'), '--region=' + REGION, '--wait')
    gc('run', 'deploy', CONFIG['service'], '--region=' + REGION, '--image=' + pinned,
       '--service-account=' + email(resource_name('api')),
       '--set-env-vars=' + env + ',GOOGLE_CLIENT_ID=' + client_id + ',PRIVACY_CONTACT_EMAIL=' + privacy_contact,
       '--set-secrets=' + secrets_flag, '--set-cloudsql-instances=' + connection,
       '--execution-environment=gen2', '--port=8080', '--cpu=1', '--memory=512Mi',
       '--min=0', '--max=3', '--concurrency=20', '--timeout=300s', '--allow-unauthenticated')
    url = gc('run', 'services', 'describe', CONFIG['service'], '--region=' + REGION,
             '--format=value(status.url)', capture=True)
    gc('run', 'services', 'update', CONFIG['service'], '--region=' + REGION,
       '--update-env-vars=PUBSUB_AUDIENCE=' + url + '/play/notifications,PUBSUB_SERVICE_EMAIL=' + email(resource_name('push')))
    # A separate job runs reconciliation even while the API scales to zero.
    gc('run', 'jobs', 'add-iam-policy-binding', resource_name('reconcile'), '--region=' + REGION,
       '--member=serviceAccount:' + email(resource_name('scheduler')), '--role=roles/run.invoker', '--format=none')
    schedule = resource_name('reconcile')
    exists = any(job['name'].split('/')[-1] == schedule for job in query('scheduler', 'jobs', 'list', '--location=' + REGION))
    gc('scheduler', 'jobs', 'update' if exists else 'create', 'http', schedule, '--location=' + REGION,
       '--schedule=*/10 * * * *', '--time-zone=Etc/UTC', '--http-method=POST',
       f'--uri=https://run.googleapis.com/v2/projects/{PROJECT}/locations/{REGION}/jobs/{schedule}:run',
       '--oauth-service-account-email=' + email(resource_name('scheduler')),
       '--oauth-token-scope=https://www.googleapis.com/auth/cloud-platform')
    topic = 'play-purchases'
    ensure_listed(['pubsub', 'topics', 'list'], 'name', f'projects/{PROJECT}/topics/{topic}',
                  ['pubsub', 'topics', 'create', topic])
    gc('pubsub', 'topics', 'add-iam-policy-binding', topic,
       '--member=serviceAccount:google-play-developer-notifications@system.gserviceaccount.com',
       '--role=roles/pubsub.publisher', '--format=none')
    gc('beta', 'services', 'identity', 'create', '--service=pubsub.googleapis.com', '--format=none')
    gc('iam', 'service-accounts', 'add-iam-policy-binding', email(resource_name('push')),
       f'--member=serviceAccount:service-{CONFIG["project_number"]}@gcp-sa-pubsub.iam.gserviceaccount.com',
       '--role=roles/iam.serviceAccountTokenCreator', '--format=none')
    subscription = 'play-purchases-api'
    exists = any(s['name'].split('/')[-1] == subscription for s in query('pubsub', 'subscriptions', 'list'))
    gc('pubsub', 'subscriptions', 'update' if exists else 'create', subscription,
       *([] if exists else ['--topic=' + topic]), '--push-endpoint=' + url + '/play/notifications',
       '--push-auth-service-account=' + email(resource_name('push')), '--push-auth-token-audience=' + url + '/play/notifications')
    print('Deployed API:', url)
    print('Configure the OAuth Android client and Play Console before testing purchases.')


def valid_privacy_contact(contact):
    return re.fullmatch(r'[A-Za-z0-9_%+-]+(?:\.[A-Za-z0-9_%+-]+)*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+', contact)


def service_origin():
    project_number = CONFIG.get('project_number', '')
    if not isinstance(project_number, str) or not re.fullmatch(r'[0-9]+', project_number):
        raise RuntimeError('Set the numeric project_number in the private deployment config')
    host_label = f'{CONFIG["service"]}-{project_number}'
    if len(host_label) > 63:
        raise RuntimeError('The API service name is too long for a deterministic URL')
    return f'https://{host_label}.{REGION}.run.app'


def stage_api(source, validate_only):
    """Create a private replacement from the single revision currently serving traffic."""
    target = CONFIG['service']
    for name in (source, target):
        if not re.fullmatch(r'[a-z](?:[a-z0-9-]{0,47}[a-z0-9])?', name):
            raise RuntimeError('Invalid Cloud Run service name')
    if source == target:
        raise RuntimeError('The source and replacement service names must differ')
    origin = service_origin()

    token = gc('auth', 'print-access-token', capture=True)
    services = f'https://run.googleapis.com/v2/projects/{PROJECT}/locations/{REGION}/services'

    def request(url, body=None):
        call = urllib.request.Request(
            url, data=json.dumps(body).encode() if body is not None else None,
            headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(call, timeout=30) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            raise RuntimeError(f'Cloud Run returned HTTP {error.code} while staging the replacement API') from None

    current = request(f'{services}/{source}')
    latest = current.get('latestReadyRevision', '').rsplit('/', 1)[-1]
    created = current.get('latestCreatedRevision', '').rsplit('/', 1)[-1]
    traffic = [item for item in current.get('trafficStatuses', []) if item.get('percent', 0) > 0]
    if (current.get('reconciling') or not latest or latest != created or len(traffic) != 1
            or traffic[0]['percent'] != 100 or traffic[0].get('revision', '').rsplit('/', 1)[-1] != latest):
        raise RuntimeError('The source service must serve all traffic from its latest ready revision')

    template = current['template']
    template.pop('revision', None)
    containers = template['containers']
    if not containers or any(not re.search(r'@sha256:[a-f0-9]{64}$', container['image']) for container in containers):
        raise RuntimeError('The source service must use images pinned by digest')
    notification_env = containers[0].setdefault('env', [])
    notification_env[:] = [item for item in notification_env if item['name'] != 'PUBSUB_AUDIENCE']
    notification_env.append({'name': 'PUBSUB_AUDIENCE', 'value': origin + '/play/notifications'})

    # Keep the runtime configuration and secret references. Leave service IAM and traffic on the source.
    replacement = {key: current[key] for key in
                   ('labels', 'annotations', 'ingress', 'launchStage', 'binaryAuthorization', 'scaling')
                   if key in current}
    replacement['template'] = template
    replacement['invokerIamDisabled'] = False
    params = urllib.parse.urlencode({'serviceId': target, 'validateOnly': str(validate_only).lower()})
    operation = request(f'{services}?{params}', replacement)
    if operation.get('error'):
        raise RuntimeError('Cloud Run rejected the replacement API configuration')
    if validate_only:
        print('Validated replacement API:', origin)
    else:
        print('Staging replacement API:', origin)
        if operation.get('name'):
            print('Cloud Run operation:', operation['name'])


def release_preflight():
    try:
        service = query('run', 'services', 'describe', CONFIG['service'], '--region=' + REGION)
        for job in [resource_name(command) for command in ('migrate', 'publish', 'reconcile')]:
            query('run', 'jobs', 'describe', job, '--region=' + REGION)
    except subprocess.CalledProcessError as error:
        raise RuntimeError('Production infrastructure is unavailable. Finish Google OAuth setup and run the initial manage.py deploy with the project owner before automated releases.') from error
    containers = service['spec']['template']['spec']['containers']
    environment = {item['name']: item for item in containers[0].get('env', [])}
    settings = {name: item.get('value', '') for name, item in environment.items()}
    client_id = settings.get('GOOGLE_CLIENT_ID', '')
    if not re.fullmatch(r'[A-Za-z0-9_-]+\.apps\.googleusercontent\.com', client_id):
        raise RuntimeError('The production service has no valid Google OAuth web client ID')
    if not valid_privacy_contact(settings.get('PRIVACY_CONTACT_EMAIL', '')):
        raise RuntimeError('The production service has no valid PRIVACY_CONTACT_EMAIL')
    worker = urllib.parse.urlsplit(settings.get('NARRIVOY_STUDIO_WORKER_URL', ''))
    if (worker.scheme != 'https' or not worker.hostname or worker.path != '/narrivoy-worker/'
            or worker.username or worker.password or worker.query or worker.fragment):
        raise RuntimeError('Configure the production HTTPS workstation worker URL before deploying')
    token = environment.get('NARRIVOY_STUDIO_WORKER_TOKEN', {}).get('valueFrom', {}).get('secretKeyRef', {})
    if not token.get('name') or not str(token.get('key', '')).isdigit():
        raise RuntimeError('Configure a pinned Secret Manager version for the workstation worker token')
    return service


def smoke(url, attempts=6):
    import time
    if not re.fullmatch(r'https://[A-Za-z0-9.-]+', url):
        raise RuntimeError('Expected the deployed HTTPS service origin')
    checks = [('/health', 200), ('/catalog?language=en', 200), ('/privacy', 200),
              ('/account-deletion', 200), ('/me', 401),
              ('/books/deployment-probe/package', 401), ('/admin/', 200), ('/admin/auth/config', 200),
              ('/admin/api/onboarding', 401), ('/admin/api/sales', 401)]
    for attempt in range(attempts):
        try:
            for path, expected in checks:
                try:
                    with urllib.request.urlopen(url + path, timeout=30) as response:
                        status = response.status
                except urllib.error.HTTPError as error:
                    status = error.code
                if status != expected:
                    raise RuntimeError(f'Smoke check {path}: expected {expected}, got {status}')
            return
        except (RuntimeError, urllib.error.URLError, TimeoutError):
            if attempt == attempts - 1:
                raise
            time.sleep(5)


def release():
    # Owner-only bootstrap is separate. CI preserves IAM, secrets, SQL and OAuth.
    service = release_preflight()
    prepared = json.loads(IMAGE_FILE.read_text())
    if prepared['source_sha256'] != source_hash():
        raise RuntimeError('Backend inputs changed; run the image stage again')
    pinned = prepared['image']
    registry = f'{REGION}-docker.pkg.dev/{PROJECT}/{CONFIG["repository"]}/api@sha256:'
    if not pinned.startswith(registry) or not re.fullmatch(r'[a-f0-9]{64}', pinned[len(registry):]):
        raise RuntimeError('Prepared image must use the configured registry and an immutable digest')
    previous_traffic = service['status'].get('traffic', [])
    previous = ','.join(f'{target["revisionName"]}={target["percent"]}'
                        for target in previous_traffic if target.get('percent', 0) > 0)
    if not previous:
        raise RuntimeError('Production has no serving revision to retain for recovery')
    # Move only the migration job before migration succeeds. Other jobs keep the
    # old image until the service passes its release checks.
    gc('run', 'jobs', 'update', resource_name('migrate'), '--region=' + REGION, *job_runtime(pinned, 'migrate'))
    gc('run', 'jobs', 'execute', resource_name('migrate'), '--region=' + REGION, '--wait')
    gc('run', 'services', 'update', CONFIG['service'], '--region=' + REGION,
       '--image=' + pinned, '--no-traffic')
    updated = query('run', 'services', 'describe', CONFIG['service'], '--region=' + REGION)
    # Cloud Run can still report the serving revision as latestReady after a no-traffic deploy.
    revision = updated['status']['latestCreatedRevisionName']
    candidate = query('run', 'revisions', 'describe', revision, '--region=' + REGION)
    ready = any(condition['type'] == 'Ready' and condition['status'] == 'True'
                for condition in candidate['status'].get('conditions', []))
    if not ready or candidate['spec']['containers'][0]['image'] != pinned:
        raise RuntimeError('The new Cloud Run revision is not ready with the prepared image')
    url = updated['status']['url']
    try:
        gc('run', 'services', 'update-traffic', CONFIG['service'], '--region=' + REGION,
           '--to-revisions=' + revision + '=100')
        smoke(url)
    except (RuntimeError, subprocess.CalledProcessError, urllib.error.URLError, TimeoutError):
        gc('run', 'services', 'update-traffic', CONFIG['service'], '--region=' + REGION,
           '--to-revisions=' + previous)
        raise
    for command in ['publish', 'reconcile']:
        gc('run', 'jobs', 'update', resource_name(command), '--region=' + REGION, *job_runtime(pinned, command))
    print('Released API:', url)
    summary = os.environ.get('GITHUB_STEP_SUMMARY')
    if summary:
        with Path(summary).open('a') as stream:
            stream.write(f'### Production release\n\nAPI: {url}\n\nRevision: `{revision}`\n\nImage: `{pinned}`\n\nPrevious traffic: `{previous}`\n')


def upload_immutable(path, object_name, content_type, checksum):
    # Read object metadata with the explicitly selected gcloud account. Only a 404
    # means absent; authentication and transient errors stop publication.
    token = gc('auth', 'print-access-token', capture=True)
    url = f'https://storage.googleapis.com/storage/v1/b/{CONFIG["bucket"]}/o/' + urllib.parse.quote(object_name, safe='')
    request = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + token})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            metadata = json.load(response)
    except urllib.error.HTTPError as error:
        if error.code != 404:
            raise
    else:
        if int(metadata['size']) != path.stat().st_size or metadata.get('metadata', {}).get('sha256') != checksum:
            raise RuntimeError('Existing immutable object has different bytes: ' + object_name)
        print('Reusing validated object:', object_name)
        return
    gc('storage', 'cp', str(path), BUCKET + '/' + object_name, '--if-generation-match=0',
       '--content-type=' + content_type, '--custom-metadata=sha256=' + checksum)


def publish(path, upload_only=False):
    path = Path(path).resolve()
    # Snapshot the package so validation and upload consume exactly the same bytes.
    with tempfile.TemporaryDirectory(prefix='narrivoy-publication-') as directory:
        snapshot = Path(directory) / 'book.bookpack'
        shutil.copyfile(path, snapshot)
        output = run(['cargo', 'run', '--locked', '--quiet', '--', 'inspect-package', str(snapshot)], capture=True)
        publication = json.loads(output)
        package_object = publication['object']
        manifest_object = package_object.replace('packages/', 'publications/', 1).replace('.bookpack', '.json')
        upload_immutable(snapshot, package_object, 'application/vnd.bluegrain.bookpack', publication['sha256'])
        manifest = Path(directory) / 'manifest.json'
        manifest.write_text(json.dumps(publication) + '\n')
        upload_immutable(manifest, manifest_object, 'application/json', hashlib.sha256(manifest.read_bytes()).hexdigest())
    if not upload_only:
        gc('run', 'jobs', 'execute', resource_name('publish'), '--region=' + REGION,
           '--update-env-vars=BOOK_MANIFEST=' + manifest_object, '--wait')
    print('Validated publication manifest:', manifest_object)
    if upload_only:
        print('Uploaded only; catalog is unchanged. Repeat publish after deploying the API.')


def status():
    print(json.dumps({'project': query('projects', 'describe', PROJECT),
                      'billing': query('billing', 'projects', 'describe', PROJECT),
                      'services': query('run', 'services', 'list', '--region=' + REGION),
                      'databases': query('sql', 'instances', 'list')}, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    for command in ['prepare', 'image', 'status', 'release-preflight', 'release']:
        sub.add_parser(command)
    sub.add_parser('database', help='Create the paid database and its runtime secret without deploying the API')
    release = sub.add_parser('deploy', help='Create the paid database and deploy the prepared API')
    release.add_argument('--google-client-id', required=True)
    stage = sub.add_parser('stage-api', help='Create a private API service from a serving revision')
    stage.add_argument('--source', required=True, help='Current Cloud Run API service name')
    stage.add_argument('--validate-only', action='store_true')
    publication = sub.add_parser('publish', help='Validate/upload a completed book and update the deployed catalog')
    publication.add_argument('package')
    publication.add_argument('--upload-only', action='store_true')
    args = parser.parse_args()
    configure()
    if args.command == 'deploy':
        deploy(args.google_client_id)
    elif args.command == 'stage-api':
        stage_api(args.source, args.validate_only)
    elif args.command == 'publish':
        publish(args.package, args.upload_only)
    else:
        globals()[args.command.replace('-', '_')]()


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, subprocess.CalledProcessError, FileNotFoundError, ValueError, KeyError, urllib.error.URLError) as error:
        print('Narrivoy deployment stopped:', error, file=sys.stderr)
        sys.exit(1)
