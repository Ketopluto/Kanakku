"""Writes latest.json, the update manifest installed copies of Kanakku read (apps/desktop/src-tauri/src/update.rs),
from the signatures (*.sig) the platform builds added to a release.

    python .github/scripts/latest_json.py <tag> <repo> <dir with the .sig files> <version> > latest.json

The app asks for releases/latest/download/latest.json, which GitHub serves from the newest published release:
installed copies see an update only once its release is published. A platform whose build has no signature is
left out (its users get the update when it does). Each key is the one the updater looks for: os-arch-installer,
then os-arch (the installer kind it was installed with first, so an .msi install keeps updating with an .msi).
"""
import datetime
import json
import pathlib
import sys

# signature file name ending -> the updater targets it serves
TARGETS = [
    ('_x64-setup.exe.sig', ['windows-x86_64-nsis', 'windows-x86_64']),
    ('_x64_en-US.msi.sig', ['windows-x86_64-msi']),
    ('_macos-apple-silicon.app.tar.gz.sig', ['darwin-aarch64-app', 'darwin-aarch64']),
    ('_macos-intel.app.tar.gz.sig', ['darwin-x86_64-app', 'darwin-x86_64']),
    ('_amd64.AppImage.sig', ['linux-x86_64-appimage', 'linux-x86_64']),
    ('_amd64.deb.sig', ['linux-x86_64-deb']),
]


def main():
    tag, repo, folder, version = sys.argv[1:5]
    platforms = {}
    for sig in sorted(pathlib.Path(folder).glob('*.sig')):
        for end, keys in TARGETS:
            if sig.name.endswith(end):
                url = f'https://github.com/{repo}/releases/download/{tag}/{sig.name[:-4]}'
                for k in keys:
                    platforms[k] = {'signature': sig.read_text(encoding='utf-8').strip(), 'url': url}
    if not platforms:
        sys.exit('no signatures found: is the TAURI_SIGNING_PRIVATE_KEY secret set?')
    print(json.dumps({
        'version': version,
        'notes': f'Kanakku {tag}',
        'pub_date': datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'platforms': platforms,
    }, indent=2))


main()
