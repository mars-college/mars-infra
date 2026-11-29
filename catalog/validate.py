#!/usr/bin/env python3
import argparse
from pathlib import Path
import re

import yaml

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / 'catalog/services.yaml'
TARGETS = ('homelab', 'vps', 'cloudflare')


def text(value):
    return isinstance(value, str) and bool(value.strip())


def validate(data, root=ROOT):
    if (not isinstance(data, dict) or set(data) != {'version', 'targets', 'services'}
            or type(data['version']) is not int or data['version'] != 1
            or data['targets'] != list(TARGETS)):
        raise ValueError('Expected catalog version 1 and targets homelab, vps, cloudflare.')
    services = data['services']
    if not isinstance(services, dict) or not services:
        raise ValueError('Expected a non-empty services mapping.')
    for key, service in services.items():
        if (not isinstance(key, str) or not re.fullmatch(r'[a-z][a-z0-9-]*', key)
                or not isinstance(service, dict) or set(service) - {'name', 'status', 'targets'}
                or not text(service.get('name')) or service.get('status', 'available') not in ('planned', 'available')):
            raise ValueError(f'{key}: invalid service entry.')
        targets = service.get('targets')
        if not isinstance(targets, dict) or set(targets) != set(TARGETS):
            raise ValueError(f'{key}: every target must have an entry.')
        for target, entry in targets.items():
            where = f'{key}/{target}'
            if (not isinstance(entry, dict) or set(entry) != {'supported', 'recipe', 'requires', 'notes'}
                    or type(entry['supported']) is not bool or not text(entry['notes'])):
                raise ValueError(f'{where}: expected supported boolean, recipe, requirements, and notes.')
            recipe = entry['recipe']
            if entry['supported']:
                if service.get('status') == 'planned':
                    raise ValueError(f'{where}: planned services cannot claim support.')
                if not text(recipe) or not recipe.startswith('deploy/'):
                    raise ValueError(f'{where}: supported entries must link to a deployment recipe.')
                path = (root / recipe).resolve()
                if not path.is_relative_to(root.resolve() / 'deploy') or not path.is_file():
                    raise ValueError(f'{where}: recipe is not a file under deploy/.')
            elif recipe is not None:
                raise ValueError(f'{where}: unsupported entries must have a null recipe.')
            needs = entry['requires']
            if (not isinstance(needs, dict) or set(needs) != {'gpu', 'ports', 'volumes', 'secrets'}
                    or type(needs['gpu']) is not bool):
                raise ValueError(f'{where}: expected GPU boolean plus ports, volumes, and secrets.')
            for field in ('ports', 'volumes', 'secrets'):
                if not isinstance(needs[field], list) or not all(map(text, needs[field])):
                    raise ValueError(f'{where}: {field} must be a list of names.')
            if not all(re.fullmatch(r'[A-Z][A-Z0-9_]*', name) for name in needs['secrets']):
                raise ValueError(f'{where}: use environment variable names, not secret values.')


def table(data):
    rows = ['| Service | Homelab | VPS | Cloudflare |', '|---|---|---|---|']
    for service in data['services'].values():
        name = service['name'] + (' (planned)' if service.get('status') == 'planned' else '')
        entries = [service['targets'][target] for target in TARGETS]
        cells = [f"[Yes](../{entry['recipe']})" if entry['supported'] else 'No' for entry in entries]
        rows.append('| ' + ' | '.join([name, *cells]) + ' |')
    return '\n'.join(rows)


def main():
    parser = argparse.ArgumentParser(description='Validate the Mars deployment catalog.')
    parser.add_argument('--markdown', action='store_true', help='Print the catalog table for README.md.')
    args = parser.parse_args()
    try:
        data = yaml.safe_load(CATALOG.read_text())
        validate(data)
    except (ValueError, yaml.YAMLError) as error:
        parser.exit(1, f'{error}\n')
    print(table(data) if args.markdown else 'Mars service catalog is valid.')


if __name__ == '__main__':
    main()
