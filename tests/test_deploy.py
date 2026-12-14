"""Exercise production failure boundaries without Google credentials or writes."""
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import urllib.error
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('deploy_manage', Path(__file__).resolve().parents[1] / 'deploy/gcp/manage.py')
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)

writer_spec = importlib.util.spec_from_file_location('production_config', Path(__file__).resolve().parents[1] / '.github/scripts/configure-production.py')
writer = importlib.util.module_from_spec(writer_spec)
writer_spec.loader.exec_module(writer)


class ConfigurationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / 'production.json'
        self.env = {'GCP_PROJECT_ID': 'example-project', 'GCP_REGION': 'us-east1',
                    'GCP_API_SERVICE': 'narrivoy-api', 'GCP_SQL_INSTANCE': 'narrivoy-postgres',
                    'GCP_PACKAGE_BUCKET': 'example-packages', 'GCP_ARTIFACT_REPOSITORY': 'backend',
                    'GCP_SERVICE_ACCOUNT': 'ci@example-project.iam.gserviceaccount.com',
                    'GCP_WORKLOAD_IDENTITY_PROVIDER': 'projects/123456/locations/global/workloadIdentityPools/github/providers/prod',
                    'NARRIVOY_DEPLOY_CONFIG': str(self.path)}

    def test_ci_config_can_be_loaded_without_personal_owner_or_billing_details(self):
        with patch.dict(os.environ, self.env, clear=True):
            writer.main()
            deploy.configure()
        self.assertEqual(deploy.CONFIG['account'], self.env['GCP_SERVICE_ACCOUNT'])
        self.assertNotIn('billing_account', deploy.CONFIG)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_resource_names_default_to_the_configured_service_prefix(self):
        self.env['GCP_API_SERVICE'] = 'existing-reader-api'
        with patch.dict(os.environ, self.env, clear=True):
            writer.main()
            deploy.configure()
        self.assertEqual(deploy.resource_name('migrate'), 'existing-reader-migrate')
        self.assertEqual(deploy.resource_name('db-password'), 'existing-reader-db-password')

    def test_resource_prefix_can_be_configured_separately_from_service(self):
        self.env['GCP_RESOURCE_PREFIX'] = 'shared-reader'
        with patch.dict(os.environ, self.env, clear=True):
            writer.main()
            deploy.configure()
        self.assertEqual(deploy.resource_name('publish'), 'shared-reader-publish')

    def test_missing_variable_does_not_write_partial_config(self):
        self.env.pop('GCP_SERVICE_ACCOUNT')
        with patch.dict(os.environ, self.env, clear=True), self.assertRaisesRegex(SystemExit, 'GCP_SERVICE_ACCOUNT'):
            writer.main()
        self.assertFalse(self.path.exists())

    def test_invalid_provider_does_not_write_config(self):
        self.env['GCP_WORKLOAD_IDENTITY_PROVIDER'] = 'invalid'
        with patch.dict(os.environ, self.env, clear=True), self.assertRaisesRegex(SystemExit, 'Invalid workload'):
            writer.main()
        self.assertFalse(self.path.exists())


class StageApiTests(unittest.TestCase):
    def setUp(self):
        config = {'project_number': '123456', 'service': 'narrivoy-api'}
        for name, value in [('CONFIG', config), ('PROJECT', 'narrivoy'), ('REGION', 'us-east1')]:
            patcher = patch.object(deploy, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.source = {
            'latestReadyRevision': 'current-reader-00003',
            'latestCreatedRevision': 'current-reader-00003',
            'trafficStatuses': [{'revision': 'current-reader-00003', 'percent': 100}],
            'ingress': 'INGRESS_TRAFFIC_ALL',
            'invokerIamDisabled': True,
            'uri': 'https://current-reader.run.app',
            'template': {
                'revision': 'current-reader-00003',
                'serviceAccount': 'reader@narrivoy.iam.gserviceaccount.com',
                'volumes': [{'name': 'cloudsql', 'cloudSqlInstance': {'instances': ['narrivoy:us-east1:reader-db']}}],
                'containers': [{
                    'image': 'us-east1-docker.pkg.dev/narrivoy/backend/api@sha256:' + 'a' * 64,
                    'env': [
                        {'name': 'DB_PASSWORD', 'valueSource': {'secretKeyRef': {'secret': 'reader-db', 'version': '1'}}},
                        {'name': 'PUBSUB_AUDIENCE', 'value': 'https://current-reader.run.app/play/notifications'},
                    ],
                }],
            },
        }

    def test_stages_new_service_with_same_runtime_and_new_notification_audience(self):
        calls = [io.BytesIO(json.dumps(self.source).encode()), io.BytesIO(b'{"name":"operations/staging"}')]
        with (
            patch.object(deploy, 'gc', return_value='test-token') as gc,
            patch.object(deploy.urllib.request, 'urlopen', side_effect=calls) as urlopen,
            patch('builtins.print'),
        ):
            deploy.stage_api('current-reader', validate_only=False)

        gc.assert_called_once_with('auth', 'print-access-token', capture=True)
        read, create = [call.args[0] for call in urlopen.call_args_list]
        services = 'https://run.googleapis.com/v2/projects/narrivoy/locations/us-east1/services'
        self.assertEqual(read.full_url, services + '/current-reader')
        self.assertEqual(read.get_method(), 'GET')
        self.assertEqual(create.full_url, services + '?serviceId=narrivoy-api&validateOnly=false')
        self.assertEqual(create.get_method(), 'POST')
        body = json.loads(create.data)
        self.assertFalse(body['invokerIamDisabled'])
        self.assertNotIn('trafficStatuses', body)
        self.assertNotIn('uri', body)
        template = body['template']
        self.assertNotIn('revision', template)
        expected = self.source['template']
        self.assertEqual(template['volumes'], expected['volumes'])
        self.assertEqual(template['serviceAccount'], expected['serviceAccount'])
        container = template['containers'][0]
        self.assertEqual(container['image'], expected['containers'][0]['image'])
        self.assertEqual(container['env'][0], expected['containers'][0]['env'][0])
        self.assertEqual(container['env'][1], {
            'name': 'PUBSUB_AUDIENCE',
            'value': 'https://narrivoy-api-123456.us-east1.run.app/play/notifications',
        })

    def test_validate_only_submits_a_non_persisting_request(self):
        calls = [io.BytesIO(json.dumps(self.source).encode()), io.BytesIO(b'{"done":true}')]
        with (
            patch.object(deploy, 'gc', return_value='test-token'),
            patch.object(deploy.urllib.request, 'urlopen', side_effect=calls) as urlopen,
            patch('builtins.print'),
        ):
            deploy.stage_api('current-reader', validate_only=True)
        self.assertTrue(urlopen.call_args.args[0].full_url.endswith('&validateOnly=true'))

    def test_does_not_copy_an_unreleased_template(self):
        self.source['latestCreatedRevision'] = 'current-reader-00004'
        response = io.BytesIO(json.dumps(self.source).encode())
        with (
            patch.object(deploy, 'gc', return_value='test-token'),
            patch.object(deploy.urllib.request, 'urlopen', return_value=response) as urlopen,
        ):
            with self.assertRaisesRegex(RuntimeError, 'latest ready revision'):
                deploy.stage_api('current-reader', validate_only=False)
        urlopen.assert_called_once()

    def test_refuses_to_stage_over_the_source(self):
        with patch.object(deploy, 'gc') as gc:
            with self.assertRaisesRegex(RuntimeError, 'names must differ'):
                deploy.stage_api('narrivoy-api', validate_only=False)
        gc.assert_not_called()


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.image = Path(self.directory.name) / 'image.json'
        self.config = {'account': 'ci@example.iam.gserviceaccount.com', 'project': 'example-project',
                       'region': 'us-east1', 'service': 'narrivoy-api', 'sql_instance': 'narrivoy-postgres',
                       'bucket': 'example-packages', 'repository': 'backend', 'android_package': 'com.bluegrain.narrivoy'}
        self.image.write_text(json.dumps({'source_sha256': 'matching-source', 'image':
            'us-east1-docker.pkg.dev/example-project/backend/api@sha256:' + 'a' * 64}))
        for name, value in [('CONFIG', self.config), ('REGION', 'us-east1'), ('PROJECT', 'example-project'), ('IMAGE_FILE', self.image)]:
            p = patch.object(deploy, name, value); p.start(); self.addCleanup(p.stop)
        p = patch.object(deploy, 'source_hash', return_value='matching-source'); p.start(); self.addCleanup(p.stop)
        self.old = {'spec': {'template': {'spec': {'containers': [{'env': [
            {'name': 'GOOGLE_CLIENT_ID', 'value': 'test.apps.googleusercontent.com'},
            {'name': 'PRIVACY_CONTACT_EMAIL', 'value': 'privacy@example.com'},
            {'name': 'NARRIVOY_STUDIO_WORKER_URL', 'value': 'https://workstation.example.com/narrivoy-worker/'},
            {'name': 'NARRIVOY_STUDIO_WORKER_TOKEN',
             'valueFrom': {'secretKeyRef': {'name': 'studio-worker-token', 'key': '1'}}}]}]}}},
            'status': {'latestReadyRevisionName': 'previous', 'traffic': [{'revisionName': 'previous', 'percent': 100}],
                       'url': 'https://example.run.app'}}
        self.new = {'status': {'latestReadyRevisionName': 'previous', 'latestCreatedRevisionName': 'candidate',
                               'url': 'https://example.run.app'}}
        self.candidate = {'status': {'conditions': [{'type': 'Ready', 'status': 'True'}]},
                          'spec': {'containers': [{'image': json.loads(self.image.read_text())['image']}]}}

    def test_missing_bootstrap_fails_before_mutation(self):
        with patch.object(deploy, 'query', side_effect=subprocess.CalledProcessError(1, ['gcloud'])), patch.object(deploy, 'gc') as gc:
            with self.assertRaisesRegex(RuntimeError, 'initial manage.py deploy'):
                deploy.release()
            gc.assert_not_called()

    def test_missing_oauth_fails_before_mutation(self):
        self.old['spec']['template']['spec']['containers'][0]['env'] = []
        with patch.object(deploy, 'query', return_value=self.old), patch.object(deploy, 'gc') as gc:
            with self.assertRaisesRegex(RuntimeError, 'OAuth'):
                deploy.release()
            gc.assert_not_called()

    def test_missing_privacy_contact_fails_before_mutation(self):
        self.old['spec']['template']['spec']['containers'][0]['env'].pop(1)
        with patch.object(deploy, 'query', return_value=self.old), patch.object(deploy, 'gc') as gc:
            with self.assertRaisesRegex(RuntimeError, 'PRIVACY_CONTACT_EMAIL'):
                deploy.release()
            gc.assert_not_called()

    def test_database_user_api_errors_do_not_echo_password(self):
        password = 'placeholder-sensitive-value'
        response = urllib.error.HTTPError('https://sqladmin.googleapis.com/', 400, password, {}, None)
        with patch.object(deploy, 'gc', return_value='test-token'), patch.object(deploy.urllib.request, 'urlopen', side_effect=response):
            with self.assertRaisesRegex(RuntimeError, '^Cloud SQL user creation returned HTTP 400$'):
                deploy.create_database_user('narrivoy-postgres', password)

    def test_changed_source_rejected_before_migration(self):
        with patch.object(deploy, 'release_preflight', return_value=self.old), patch.object(deploy, 'source_hash', return_value='changed'), patch.object(deploy, 'gc') as gc:
            with self.assertRaisesRegex(RuntimeError, 'inputs changed'):
                deploy.release()
            gc.assert_not_called()

    def test_untrusted_registry_rejected_before_migration(self):
        data = json.loads(self.image.read_text()); data['image'] = data['image'].replace('example-project', 'other-project')
        self.image.write_text(json.dumps(data))
        with patch.object(deploy, 'release_preflight', return_value=self.old), patch.object(deploy, 'gc') as gc:
            with self.assertRaisesRegex(RuntimeError, 'configured registry'):
                deploy.release()
            gc.assert_not_called()

    def test_migration_failure_keeps_service_and_background_jobs_unchanged(self):
        def fail_migration(*args, **kwargs):
            if args[:3] == ('run', 'jobs', 'execute'):
                raise subprocess.CalledProcessError(1, ['gcloud'])
        with patch.object(deploy, 'release_preflight', return_value=self.old), patch.object(deploy, 'gc', side_effect=fail_migration) as gc:
            with self.assertRaises(subprocess.CalledProcessError): deploy.release()
            self.assertTrue(all(c.args[:2] == ('run', 'jobs') for c in gc.call_args_list))
            self.assertEqual(len(gc.call_args_list), 2)

    def test_failed_smoke_restores_previous_traffic_and_keeps_old_job_images(self):
        with patch.object(deploy, 'release_preflight', return_value=self.old), patch.object(deploy, 'query', side_effect=[self.new, self.candidate]), patch.object(deploy, 'gc') as gc, patch.object(deploy, 'smoke', side_effect=RuntimeError('unhealthy')):
            with self.assertRaisesRegex(RuntimeError, 'unhealthy'): deploy.release()
            self.assertIn('--to-revisions=previous=100', gc.call_args_list[-1].args)
            jobs = [c.args[3] for c in gc.call_args_list if c.args[:3] == ('run', 'jobs', 'update')]
            self.assertEqual(jobs, ['narrivoy-migrate'])

    def test_success_updates_jobs_only_after_smoke(self):
        calls = []
        with patch.object(deploy, 'release_preflight', return_value=self.old), patch.object(deploy, 'query', side_effect=[self.new, self.candidate]), patch.object(deploy, 'gc', side_effect=lambda *a, **k: calls.append(a)), patch.object(deploy, 'smoke', side_effect=lambda url: calls.append(('smoke', url))):
            deploy.release()
        smoke_index = next(i for i, c in enumerate(calls) if c[0] == 'smoke')
        for command in ['migrate', 'publish', 'reconcile']:
            job = next(c for c in calls if c[:4] == ('run', 'jobs', 'update', 'narrivoy-' + command))
            self.assertIn('--command=/usr/local/bin/narrivoy-api', job)
            self.assertIn('--args=' + command, job)
        for job in ['narrivoy-publish', 'narrivoy-reconcile']:
            self.assertGreater(next(i for i, c in enumerate(calls) if c[:4] == ('run', 'jobs', 'update', job)), smoke_index)
        self.assertTrue(any('--no-traffic' in c for c in calls))
        self.assertTrue(any('--to-revisions=candidate=100' in c for c in calls))


if __name__ == '__main__':
    unittest.main()
