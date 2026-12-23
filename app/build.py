#!/usr/bin/env python3
"""Сборка POS Контроль:
   dist/index.html — единый файл для превью и быстрого шаринга
   web/            — PWA-сборка (для хостинга и для Capacitor/APK)
"""
import base64
import datetime
import json
import os
import re
import shutil
import sys

VERSION = '3.6.55'

ROOT = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(ROOT, 'src')
DIST = os.path.join(ROOT, 'dist')
WEB = os.path.join(ROOT, 'web')
IOS = os.path.join(ROOT, 'ios-build')
LINKS = os.path.join(ROOT, 'release-links.json')

# Откуда скачивать APK, если в release-links.json для версии ещё нет ссылки:
# постоянный адрес файла из ветки server-status (его кладёт workflow сборки).
APK_FALLBACK = ('https://github.com/Aleksandr-pro/POS-SYSTEM/raw/server-status/'
                'artifacts/POS-Kontrol-%s.apk')
# Прямая ссылка на файл Google Диска (APK < 100 МБ скачивается без предупреждений)
DRIVE_DOWNLOAD = 'https://drive.google.com/uc?export=download&id=%s'

SCRIPTS = [
    'safety.js', 'xlsx.js', 'import-data.js', 'photo-store.js', 'core.js', 'api.js', 'selfcheck.js', 'day-copy.js', 'night-backup.js', 'ui.js',
    'pages-auth.js', 'pages-dashboard.js', 'pages-cash.js',
    'pages-products.js', 'pages-stock.js', 'pages-points.js', 'pages-time.js',
    'pages-analytics.js', 'manual-sale.js', 'pages-changes.js', 'server-audit.js',
    'pages-settings.js', 'pages-check.js', 'update.js', 'main.js'
]


def release_links():
    """Ссылки на готовые файлы и текст «что нового» — по версиям.
    Файл лежит в корне app/ и на сайт не публикуется."""
    try:
        with open(LINKS, encoding='utf-8') as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def write_manifest():
    """version.json — какая версия актуальна и откуда её взять.
    Это единственное, что читают старые копии приложения, чтобы узнать
    о новой версии. Кладём его рядом с приложением (в корень сайта)."""
    links = release_links()
    drive = (links.get('apk') or {}).get(VERSION)
    if drive and not str(drive).startswith('http'):
        # в файле храним только id файла на Google Диске — адрес собираем здесь
        drive = DRIVE_DOWNLOAD % str(drive)
    # Основная ссылка — файл на GitHub: отдаётся как файл, без экранов-предупреждений.
    # Диск для APK показывает страницу «не удалось проверить на вирусы», поэтому он
    # идёт запасным путём (там нужно нажать «Скачать всё равно»).
    apk = APK_FALLBACK % VERSION
    manifest = {
        'app': 'pos-kontrol',
        'version': VERSION,
        'releasedAt': datetime.date.today().isoformat(),
        'forced': True,
        'graceSec': 180,
        'notes': (links.get('notes') or {}).get(VERSION, ''),
        'apk': apk,
        'apkDrive': drive or '',
        'apkSource': 'github',
        'page': 'https://pos-kontrol.vercel.app/'
    }
    text = json.dumps(manifest, ensure_ascii=False, indent=2) + '\n'
    with open(os.path.join(WEB, 'version.json'), 'w', encoding='utf-8') as f:
        f.write(text)
    print('version.json: %s (APK: %s)' % (VERSION, manifest['apkSource']))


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
    write_manifest()
    build_single()
    sync_ios()
    sync_desktop()
