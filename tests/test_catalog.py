from pathlib import Path
import unittest

import yaml

from catalog.validate import CATALOG, table, validate


class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.data = yaml.safe_load(CATALOG.read_text())

    def test_catalog_and_readme_table(self):
        validate(self.data)
        self.assertTrue({'mars-mcp', 'mars-agents', 'cuelight-control', 'postgres', 'files', 'local-model',
                         'drive-sheets', 'calendar', 'discord-archive', 'daily-summary', 'public-site', 'ingress'}
                        <= self.data['services'].keys())
        readme = Path(CATALOG.parent, 'README.md').read_text()
        self.assertIn(table(self.data), readme)

    def test_missing_target(self):
        del self.data['services']['mars-mcp']['targets']['vps']
        with self.assertRaisesRegex(ValueError, 'every target'):
            validate(self.data)

    def test_invalid_recipe_path(self):
        self.data['services']['mars-mcp']['targets']['vps']['recipe'] = 'deploy/../README.md'
        with self.assertRaisesRegex(ValueError, 'not a file under deploy'):
            validate(self.data)

    def test_secret_names_only(self):
        self.data['services']['mars-mcp']['targets']['vps']['requires']['secrets'] = ['not-a-variable-name']
        with self.assertRaisesRegex(ValueError, 'environment variable names'):
            validate(self.data)
