#!/usr/bin/env python3
"""Сборка POS Контроль:
   dist/index.html — единый файл для превью и быстрого шаринга
   web/            — PWA-сборка (для хостинга и для Capacitor/APK)
"""
import base64
import os
import re
import shutil
import sys

VERSION = '3.6.44'

ROOT = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(ROOT, 'src')
DIST = os.path.join(ROOT, 'dist')
WEB = os.path.join(ROOT, 'web')
IOS = os.path.join(ROOT, 'ios-build')

SCRIPTS = [
    'safety.js', 'xlsx.js', 'import-data.js', 'photo-store.js', 'core.js', 'api.js', 'selfcheck.js', 'day-copy.js', 'night-backup.js', 'ui.js',
    'pages-auth.js', 'pages-dashboard.js', 'pages-cash.js',
    'pages-products.js', 'pages-stock.js', 'pages-points.js', 'pages-time.js',
    'pages-analytics.js', 'pages-manual.js', 'pages-changes.js', 'pages-help.js', 'server-audit.js',
    'pages-settings.js', 'pages-check.js', 'main.js'
]


def with_version(name, text):
    """Подставляет версию из VERSION: и в интерфейс, и в имя кэша service worker."""
    if name == 'core.js':
        return re.sub(r"version: '[^']*'", "version: '%s'" % VERSION, text, count=1)
    if name == 'sw.js':
        return re.sub(r"var CACHE_NAME = '[^']*';",
                      "var CACHE_NAME = 'pos-kontrol-v%s';" % VERSION, text, count=1)
    return text


def read(name):
    with open(os.path.join(SRC, name), encoding='utf-8') as f:
        return with_version(name, f.read())


def build_web():
    if os.path.isdir(WEB):
        shutil.rmtree(WEB)
    os.makedirs(WEB)
    for name in os.listdir(SRC):
        if name.endswith(('.html', '.css', '.js', '.json')):
            shutil.copy2(os.path.join(SRC, name), os.path.join(WEB, name))
    shutil.copytree(os.path.join(ROOT, 'icons'), os.path.join(WEB, 'icons'))
    for name in ('core.js', 'sw.js'):
        target = os.path.join(WEB, name)
        with open(target, encoding='utf-8') as f:
            patched = with_version(name, f.read())
        with open(target, 'w', encoding='utf-8') as f:
            f.write(patched)
    print('web/ собрана')


def build_single():
    os.makedirs(DIST, exist_ok=True)
    html = read('index.html')
    css = read('styles.css')

    icon_b64 = base64.b64encode(open(os.path.join(ROOT, 'icons', 'icon-192.png'), 'rb').read()).decode()

    html = html.replace('<link rel="manifest" href="manifest.json">', '')
    html = html.replace('<link rel="icon" href="icons/icon-192.png" sizes="192x192" type="image/png">',
                        '<link rel="icon" href="data:image/png;base64,' + icon_b64 + '" type="image/png">')
    html = html.replace('<link rel="apple-touch-icon" href="icons/icon-192.png">',
                        '<link rel="apple-touch-icon" href="data:image/png;base64,' + icon_b64 + '">')
    html = html.replace('<link rel="stylesheet" href="styles.css">', '<style>\n' + css + '\n</style>')

    for name in SCRIPTS:
        code = read(name)
        tag = '<script src="' + name + '"></script>'
        if tag not in html:
            raise SystemExit('Не найден тег для ' + name)
        # защищаемся от закрывающих тегов внутри кода
        safe = code.replace('</script>', '<\\/script>')
        html = html.replace(tag, '<script>\n' + safe + '\n</script>')

    # sw-регистрация не нужна в едином файле
    html = re.sub(r'<script>\s*// Service worker.*?</script>', '', html, flags=re.S)

    out = os.path.join(DIST, 'index.html')
    with open(out, 'w', encoding='utf-8') as f:
        f.write(html)
    size = os.path.getsize(out)
    print('dist/index.html: %.1f КБ' % (size / 1024))


def sync_ios():
    """Копия web/ в ios-build/ — это корень сайта на Vercel (rootDirectory).
    Служебные vercel.json, _headers и _redirects остаются нетронутыми."""
    if not os.path.isdir(IOS):
        return
    for name in os.listdir(WEB):
        src = os.path.join(WEB, name)
        dst = os.path.join(IOS, name)
        if os.path.isdir(src):
            if os.path.isdir(dst):
                shutil.rmtree(dst)
            shutil.copytree(src, dst)
        else:
            shutil.copy2(src, dst)
    print('ios-build/ синхронизирована (сайт)')


def sync_desktop():
    """Единый HTML кладём и в настольную версию (app/desktop/app/index.html):
    иначе .exe собирается со старым содержимым."""
    target_dir = os.path.join(ROOT, 'desktop', 'app')
    if not os.path.isdir(os.path.join(ROOT, 'desktop')):
        return
    os.makedirs(target_dir, exist_ok=True)
    src = os.path.join(DIST, 'index.html')
    dst = os.path.join(target_dir, 'index.html')
    shutil.copy2(src, dst)
    print('desktop/app/index.html обновлён (настольная версия)')


if __name__ == '__main__':
    build_web()
    build_single()
    sync_ios()
    sync_desktop()
