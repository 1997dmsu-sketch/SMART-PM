"""Archive safety and mandatory-gate tests. No SDK, HTTP or device execution."""
from pathlib import Path
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('package_release', Path(__file__).with_name('package-release.py'))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ArchiveSafety(unittest.TestCase):
    def check_entry(self, name, symlink=False):
        payload = io.BytesIO()
        with zipfile.ZipFile(payload, 'w') as archive:
            entry = zipfile.ZipInfo(name)
            if symlink:
                entry.external_attr = 0o120777 << 16
            archive.writestr(entry, b'synthetic-only')
        payload.seek(0)
        with tempfile.TemporaryDirectory() as destination, zipfile.ZipFile(payload) as archive:
            release.validate_archive(archive, destination)
            self.assertEqual(list(Path(destination).iterdir()), [], 'validation must not extract bytes')

    def test_ordinary_project_path(self):
        self.check_entry('SMART-PM/miniprogram/app.json')

    def test_cross_platform_traversal_and_ads(self):
        for name in ('SMART-PM/../outside', '/SMART-PM/absolute', 'other/app.json',
                     'SMART-PM/C:/secret', 'SMART-PM/a\\..\\outside', 'SMART-PM/a:stream',
                     'SMART-PM/folder./x', 'SMART-PM/folder /x', 'SMART-PM/CON',
                     'SMART-PM/nul.txt', 'SMART-PM/com1.log', 'SMART-PM/a\x01b'):
            with self.subTest(name=name), self.assertRaises(SystemExit):
                self.check_entry(name)

    def test_secrets_dependencies_and_symlinks(self):
        for name in ('SMART-PM/.env', 'SMART-PM/.env.production', 'SMART-PM/.env.example',
                     'SMART-PM/.ENV', 'SMART-PM/.ENV.PRODUCTION',
                     'SMART-PM/project.private.config.json', 'SMART-PM/node_modules/sdk/index.js',
                     'SMART-PM/dist/old.zip', 'SMART-PM/.git/config', 'SMART-PM/secrets.local.md'):
            with self.subTest(name=name), self.assertRaises(SystemExit):
                self.check_entry(name)
        with self.assertRaises(SystemExit):
            self.check_entry('SMART-PM/link', symlink=True)

    def test_windows_case_aliases_and_duplicate_entries(self):
        for names in (['SMART-PM/A.js', 'SMART-PM/a.js'],
                      ['SMART-PM/Dir/a.js', 'SMART-PM/dir/b.js'],
                      ['SMART-PM/a.js', 'SMART-PM/a.js']):
            payload = io.BytesIO()
            with zipfile.ZipFile(payload, 'w') as archive:
                for name in names:
                    archive.writestr(name, b'synthetic')
            payload.seek(0)
            with tempfile.TemporaryDirectory() as destination, zipfile.ZipFile(payload) as archive, \
                    self.assertRaises(SystemExit):
                release.validate_archive(archive, destination)

    def test_gate_failure_precedes_test_execution_in_all_profiles(self):
        with tempfile.TemporaryDirectory() as destination:
            checkout = Path(destination)
            package = '{"version":"1.2.3"}'
            (checkout / 'package.json').write_text(package)
            payload = io.BytesIO()
            with zipfile.ZipFile(payload, 'w') as archive:
                archive.writestr('SMART-PM/package.json', package)
                archive.writestr('SMART-PM/project.config.json', '{"appid":"wx1111111111111111"}')
            runtime = b'{"mode":"live","cloudEnv":"synthetic-env","allowDeviceOperations":false}'
            remote_runtime = json.dumps({'mode': 'live', 'cloudEnv': 'synthetic-env',
                'allowDeviceOperations': True, 'allowResidentFaceOperations': False,
                'allowLockCredentialOperations': False, 'checkinFaceTestEntry': False,
                'testPropertyPreset': False}).encode()
            for profile in ('legacy', 'checkin-face', 'remote-door', 'resident-face', 'resident-pin'):
                calls = []
                def run(command, **kwargs):
                    calls.append(command)
                    status = 0 if command[1] == 'scripts/checkin-face-static-check.mjs' else 1
                    return release.subprocess.CompletedProcess(command, status, stdout='synthetic gate result\n')
                def output(command, **kwargs):
                    if profile in ('resident-face', 'resident-pin') and command[:2] != ['git', 'archive']:
                        return json.dumps(dict(json.loads(remote_runtime), allowResidentFaceOperations=True, allowLockCredentialOperations=profile == 'resident-pin')).encode()
                    return payload.getvalue() if command[:2] == ['git', 'archive'] else (remote_runtime if profile == 'remote-door' else runtime)
                argv = ['package-release.py', '--live'] + ([] if profile == 'legacy' else ['--' + profile])
                if profile in ('resident-face', 'resident-pin'):
                    argv.append('--remote-door')
                if profile == 'resident-pin':
                    argv.append('--resident-face')
                with self.subTest(profile=profile), \
                        patch.object(release, 'ROOT', checkout), \
                        patch.object(release, 'git', side_effect=lambda *args: '' if args[0] == 'status' else '1' * 40), \
                        patch.object(release.sys, 'argv', argv), \
                        patch.object(release.shutil, 'which', side_effect=lambda name: name), \
                        patch.object(release.subprocess, 'check_output', side_effect=output), \
                        patch.object(release.subprocess, 'run', side_effect=run), \
                        self.assertRaisesRegex(SystemExit, 'Archive validation failed'):
                    release.main()
                self.assertEqual([c[1] for c in calls],
                                 ['scripts/checkin-face-static-check.mjs', 'scripts/verify-checkin-face-sources.mjs'])
                self.assertEqual('--remote-door' in calls[0], profile in ('remote-door', 'resident-face','resident-pin'))
                self.assertEqual('--resident-pin' in calls[0], profile == 'resident-pin')
                self.assertEqual('--resident-face' in calls[0], profile in ('resident-face', 'resident-pin'))
                self.assertFalse((checkout / 'dist').exists(), 'failed source gate must produce no release directory')

    def test_remote_door_profile_rejects_incompatible_arguments_before_git(self):
        for arguments in (['--live','--remote-door','--resident-pin'], ['--live','--resident-face'], ['--remote-door'], ['--live', '--remote-door', '--checkin-face']):
            with self.subTest(arguments=arguments), \
                    patch.object(release.sys, 'argv', ['package-release.py', *arguments]), \
                    patch.object(release, 'git') as git_call, \
                    self.assertRaises(SystemExit):
                release.main()
            git_call.assert_not_called()

    def test_remote_door_requires_each_explicit_runtime_flag(self):
        valid = {'mode': 'live', 'cloudEnv': 'synthetic-env', 'allowDeviceOperations': True,
                 'allowResidentFaceOperations': False, 'allowLockCredentialOperations': False,
                 'checkinFaceTestEntry': False, 'testPropertyPreset': False}
        with tempfile.TemporaryDirectory() as destination:
            checkout = Path(destination)
            package = '{"version":"1.2.3"}'
            (checkout / 'package.json').write_text(package)
            payload = io.BytesIO()
            with zipfile.ZipFile(payload, 'w') as archive:
                archive.writestr('SMART-PM/package.json', package)
                archive.writestr('SMART-PM/project.config.json', '{"appid":"wx1111111111111111"}')
            for key in ('mode', 'allowDeviceOperations', 'allowResidentFaceOperations',
                        'allowLockCredentialOperations', 'checkinFaceTestEntry', 'testPropertyPreset'):
                for missing in (False, True):
                    runtime = dict(valid)
                    if missing:
                        del runtime[key]
                    else:
                        runtime[key] = 'demo' if key == 'mode' else not runtime[key]
                    def output(command, **kwargs):
                        return payload.getvalue() if command[:2] == ['git', 'archive'] else json.dumps(runtime).encode()
                    with self.subTest(key=key, missing=missing), \
                            patch.object(release, 'ROOT', checkout), \
                            patch.object(release, 'git', side_effect=lambda *args: '' if args[0] == 'status' else '1' * 40), \
                            patch.object(release.sys, 'argv', ['package-release.py', '--live', '--remote-door']), \
                            patch.object(release.subprocess, 'check_output', side_effect=output), \
                            patch.object(release.subprocess, 'run') as runner, \
                            self.assertRaises(SystemExit):
                        release.main()
                    runner.assert_not_called()
                    self.assertFalse((checkout / 'dist').exists())

    def test_offline_profile_preserves_legacy_http_profile(self):
        with tempfile.TemporaryDirectory() as destination:
            checkout = Path(destination)
            (checkout / 'tests').mkdir()
            with patch.object(release.shutil, 'which', side_effect=lambda name: name):
                scoped = release.validation_commands(checkout, True)
                legacy = release.validation_commands(checkout, False)
                remote = release.validation_commands(checkout, remote_door=True)
            self.assertTrue(any('test:admin' in str(c) for c in legacy))
            self.assertFalse(any('test:admin' in str(c) for c in scoped))
            self.assertTrue(any('--require' in c and '--test' in c for c in scoped))
            self.assertEqual(remote[0][1:], ['scripts/checkin-face-static-check.mjs', '--remote-door'])
            self.assertEqual(remote[1][1:], ['scripts/verify-checkin-face-sources.mjs'])
            self.assertEqual([c for c in remote if '--test' in c][-1][-1],
                             'admin-web/tests/tenant-password-routes.test.mjs')

    def test_remote_door_groups_cover_every_root_and_admin_test_once(self):
        with tempfile.TemporaryDirectory() as destination:
            checkout = Path(destination)
            root_names = ['tests/a.test.cjs', 'tests/b.test.cjs']
            admin_names = ['admin-web/tests/server.test.mjs',
                           'admin-web/tests/face-ui.test.mjs',
                           'admin-web/tests/tenant-password-routes.test.mjs']
            for name in [*root_names, *admin_names]:
                file = checkout / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text('// synthetic test file')
            with patch.object(release.shutil, 'which', side_effect=lambda name: name):
                commands = release.validation_commands(checkout, remote_door=True)
            groups = [command for command in commands if '--test' in command]
            self.assertEqual(len(groups), 3)
            self.assertIn('--require', groups[0])
            self.assertNotIn('--require', groups[1])
            self.assertIn('--require', groups[2])
            self.assertEqual(groups[0][groups[0].index('--test') + 1:], sorted(root_names))
            self.assertEqual(groups[1][groups[1].index('--test') + 1:],
                             sorted(name for name in admin_names if 'tenant-password-routes' not in name))
            self.assertEqual(groups[2][groups[2].index('--test') + 1:],
                             ['admin-web/tests/tenant-password-routes.test.mjs'])
            included = [name for group in groups for name in group[group.index('--test') + 1:]]
            self.assertCountEqual(included, root_names + admin_names)
            self.assertEqual(len(included), len(set(included)))
            self.assertEqual(commands[-2][1:], ['scripts/check-miniprogram.mjs'])
            self.assertEqual(commands[-1][1:], ['scripts/test-package-release.py'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
