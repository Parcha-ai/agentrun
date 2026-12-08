"""The installable CLI carries notices and never packages source-machine state."""
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import unittest
import zipfile

ROOT=Path(__file__).resolve().parents[1]
# The release sets the version (docs/releasing.md); the archives are named by whatever pyproject.toml says.
IDENTITY='parcha_agentrun_connector-'+tomllib.loads((ROOT/'pyproject.toml').read_text())['project']['version']
spec=importlib.util.spec_from_file_location('agentrun_build_backend',ROOT/'build_support/backend.py')
backend=importlib.util.module_from_spec(spec);spec.loader.exec_module(backend)

class Packaging(unittest.TestCase):
    def assert_installed_labels(self,wheel):
        sample='AIza'+'Ab7_'*8+'Ab7'
        result=subprocess.run([sys.executable,'-IB','-c','''
import json,sys
sys.path.insert(0,sys.argv[1])
from agentrun_connector.session_labels import label
json.dump([label(value) for value in json.load(sys.stdin)],sys.stdout)
''',str(wheel)],input=json.dumps(['Example session',sample]),text=True,capture_output=True,check=True)
        self.assertEqual(json.loads(result.stdout),['Example session',None])

    def test_wheel_carries_license_notice_provenance_and_remote_entrypoint(self):
        with tempfile.TemporaryDirectory() as temp:
            name=backend.build_wheel(temp)
            with zipfile.ZipFile(Path(temp)/name) as wheel:
                prefix=IDENTITY+'.dist-info/'
                self.assertIn('Apache License',wheel.read(prefix+'licenses/LICENSE').decode())
                self.assertIn('Parcha',wheel.read(prefix+'licenses/NOTICE').decode())
                self.assertIn('0.1.10',wheel.read(prefix+'PROVENANCE.md').decode())
                self.assertIn('agentrun-connector = agentrun_connector.cli:main',wheel.read(prefix+'entry_points.txt').decode())
                metadata=wheel.read(prefix+'METADATA').decode()
                self.assertIn('Name: parcha-agentrun-connector\n',metadata)
                self.assertIn('Project-URL: Source, https://github.com/Parcha-ai/agentrun/tree/main/connector\n',metadata)
                self.assertIn('# AgentRun source connector',metadata.split('\n\n',1)[1])
                self.assertIn('agentrun_connector/remote.py',wheel.namelist())
                self.assertIn('agentrun_connector/secret_shapes.json',wheel.namelist())
                self.assertFalse(any('/tests/' in item or '__pycache__' in item for item in wheel.namelist()))
            self.assert_installed_labels(Path(temp)/name)
    def test_sdist_excludes_private_states_venv_and_arbitrary_root_files(self):
        original=backend.ROOT
        with tempfile.TemporaryDirectory() as temp:
            source=Path(temp)/'source';shutil.copytree(ROOT,source,ignore=shutil.ignore_patterns('__pycache__'))
            for path in ('.agentrun/config.json','.venv/private.py','source-state/private.py','src/.hidden/private.py','private.json'):
                candidate=source/path;candidate.parent.mkdir(parents=True,exist_ok=True);candidate.write_text('synthetic-private-fixture')
            backend.ROOT=source
            try:
                name=backend.build_sdist(str(Path(temp)/'out'))
                with tarfile.open(Path(temp)/'out'/name) as archive:
                    names=archive.getnames()
                    self.assertEqual(name,IDENTITY+'.tar.gz')
                    self.assertTrue(any(item.endswith('/src/agentrun_connector/remote.py') for item in names))
                    self.assertTrue(any(item.endswith('/src/agentrun_connector/secret_shapes.json') for item in names))
                    self.assertIn('Name: parcha-agentrun-connector\n',archive.extractfile(IDENTITY+'/PKG-INFO').read().decode())
                    self.assertFalse(any('private' in item or '.venv/' in item or '.agentrun/' in item for item in names))
                    archive.extractall(Path(temp)/'unpacked',filter='data')
                backend.ROOT=Path(temp)/'unpacked'/IDENTITY
                wheel=backend.build_wheel(str(Path(temp)/'wheel'))
                self.assert_installed_labels(Path(temp)/'wheel'/wheel)
            finally:backend.ROOT=original
