#!/usr/bin/env python3
"""Export the approved Narrivoy artwork to app and studio resources."""
from pathlib import Path
import shutil
import subprocess
from zipfile import ZipFile, ZIP_DEFLATED

BRAND = Path(__file__).resolve().parent
ROOT = BRAND.parents[1]
RES = ROOT / 'android/app/src/main/res'
STUDIO = ROOT / 'generation/admin'


def scale(source, destination, size):
    destination.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y',
                    '-i', str(source), '-vf', f'scale={size}:{size}:flags=lanczos',
                    '-frames:v', '1', str(destination)], check=True)


def main():
    if not shutil.which('ffmpeg'):
        raise SystemExit('Install ffmpeg to export the approved icon masters.')
    master = BRAND / 'icon-master.png'
    adaptive = BRAND / 'icon-adaptive-master.png'
    for size in [120, 512, 1024]:
        scale(master, BRAND / f'icon-{size}.png', size)
    for density, size in [('mdpi', 48), ('hdpi', 72), ('xhdpi', 96),
                          ('xxhdpi', 144), ('xxxhdpi', 192)]:
        scale(master, RES / f'mipmap-{density}/ic_narrivoy.png', size)
    scale(adaptive, RES / 'drawable-nodpi/narrivoy_adaptive_art.png', 432)
    scale(master, RES / 'drawable-nodpi/narrivoy_brand_mark.png', 192)
    for size in [96, 180, 192, 512]:
        name = 'narrivoy-icon.png' if size == 96 else f'narrivoy-icon-{size}.png'
        scale(master, STUDIO / name, size)
    with ZipFile(BRAND / 'narrivoy-icons.zip', 'w', ZIP_DEFLATED) as archive:
        for name in ['icon-master.png', 'icon-adaptive-master.png',
                     'icon-1024.png', 'icon-512.png', 'icon-120.png', 'provenance.json']:
            archive.write(BRAND / name, name)
        for path in sorted(RES.rglob('*')):
            if path.is_file() and 'narrivoy' in path.name:
                archive.write(path, Path('android/res') / path.relative_to(RES))
        for name in ['narrivoy-icon.png', 'narrivoy-icon-180.png',
                     'narrivoy-icon-192.png', 'narrivoy-icon-512.png', 'site.webmanifest']:
            archive.write(STUDIO / name, Path('studio') / name)
    print('Narrivoy app, studio, store artwork and downloadable kit refreshed.')


if __name__ == '__main__':
    main()
