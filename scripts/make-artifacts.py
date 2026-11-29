#!/usr/bin/env python3
"""Готовит файлы для раздачи: ZIP сайта для iPhone и один HTML для компьютера.

Использование:
  python3 scripts/make-artifacts.py 3.6.1
  (складывает в app/dist: POS-Kontrol-3.6.1-iOS.zip и POS-Контроль-3.6.1.html)
"""
import os
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP = os.path.join(ROOT, 'app')
IOS = os.path.join(APP, 'ios-build')
DIST = os.path.join(APP, 'dist')

# служебное для хостинга на Vercel — в архиве для iPhone не нужно
SKIP_DIRS = {'node_modules', '.git', 'build', 'release'}
SKIP_FILES = {'.DS_Store', 'vercel.json', '_headers', '_redirects'}


def make_zip(version):
    name = 'POS-Kontrol-%s-iOS.zip' % version
    target = os.path.join(DIST, name)
    count = 0
    with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as archive:
        for base, dirs, files in os.walk(IOS):
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
            for item in files:
                if item in SKIP_FILES:
                    continue
                full = os.path.join(base, item)
                rel = os.path.relpath(full, IOS)
                archive.write(full, rel)
                count += 1
    return target, count


def make_html(version):
    source = os.path.join(DIST, 'index.html')
    target = os.path.join(ROOT, 'builds', 'POS-Контроль-%s.html' % version)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(source, 'rb') as src, open(target, 'wb') as dst:
        dst.write(src.read())
    return target


def main():
    version = sys.argv[1] if len(sys.argv) > 1 else '3.6.1'
    os.makedirs(DIST, exist_ok=True)

    html_path = make_html(version)
    print('HTML: %s (%.1f КБ)' % (html_path, os.path.getsize(html_path) / 1024))

    zip_path, count = make_zip(version)
    print('ZIP:  %s (%.1f КБ, файлов %d)' % (zip_path, os.path.getsize(zip_path) / 1024, count))
    return 0


if __name__ == '__main__':
    sys.exit(main())
