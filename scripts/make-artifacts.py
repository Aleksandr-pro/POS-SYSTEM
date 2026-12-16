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


BAT = r"""@echo off
rem POS Kontrol - zapusk na kompyutere v okne bez brauzernyh vkladok.
setlocal
cd /d "%~dp0"
set "APP=POS-Kontrol-{version}.html"
if not exist "%APP%" (
  echo Ne nayden fayl %APP%
  pause
  exit /b 1
)
set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
set "CHROME86=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
set "EDGE64=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

if exist "%CHROME%" (
  start "" "%CHROME%" --app="file:///%~dp0%APP%" --window-size=1400,900
  exit /b
)
if exist "%CHROME86%" (
  start "" "%CHROME86%" --app="file:///%~dp0%APP%" --window-size=1400,900
  exit /b
)
if exist "%EDGE%" (
  start "" "%EDGE%" --app="file:///%~dp0%APP%" --window-size=1400,900
  exit /b
)
if exist "%EDGE64%" (
  start "" "%EDGE64%" --app="file:///%~dp0%APP%" --window-size=1400,900
  exit /b
)
start "" "%APP%"
"""

README = """POS Контроль {version} — версия для компьютера
=============================================

Что внутри
  POS-Kontrol-{version}.html  — всё приложение в одном файле, интернет для работы не нужен
  Запустить.bat              — открывает приложение в отдельном окне (Chrome или Edge)

Как запустить
  1. Распакуйте архив в папку (например, C:\POS-Kontrol).
  2. Дважды щёлкните «Запустить.bat».
     Откроется окно без адресной строки и вкладок — как обычная программа.
  3. Если окно не открылось, щёлкните по POS-Kontrol-{version}.html правой кнопкой
     и выберите «Открыть с помощью» → Chrome или Edge.

Вход и данные
  Логин и пароль те же, что на сайте. Данные синхронизируются с сервером:
  при запуске и раз в 10 минут приложение забирает полный снимок, поэтому
  телефон, компьютер и сайт показывают одно и то же.
  «Настройки → Взять данные с сервера» — принудительно подтянуть состояние сервера.
  «Настройки → Только чтение» — режим, в котором компьютер ничего не отправляет на сервер.

Важно
  Данные этого компьютера хранятся в браузере (Chrome/Edge), а не в папке.
  Не очищайте данные сайтов для этой страницы, иначе локальная копия пропадёт
  (на сервере данные останутся, подтянутся заново). Резервная копия —
  «Настройки → Скачать копию (JSON)».
"""


def make_windows_zip(version):
    """Пакет для компьютера: один HTML + ярлык запуска в отдельном окне.

    Не требует установки и не зависит от wine/electron на сборщике —
    поэтому собирается всегда, в отличие от .exe.
    """
    name = 'POS-Kontrol-%s-Windows.zip' % version
    target = os.path.join(DIST, name)
    source = os.path.join(DIST, 'index.html')
    with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.write(source, 'POS-Kontrol-%s.html' % version)
        archive.writestr('Запустить.bat', BAT.format(version=version).replace('\n', '\r\n'))
        archive.writestr('Как запустить.txt', README.format(version=version))
    return target


def main():
    version = sys.argv[1] if len(sys.argv) > 1 else '3.6.1'
    os.makedirs(DIST, exist_ok=True)

    html_path = make_html(version)
    print('HTML: %s (%.1f КБ)' % (html_path, os.path.getsize(html_path) / 1024))

    win_path = make_windows_zip(version)
    print('WIN:  %s (%.1f КБ)' % (win_path, os.path.getsize(win_path) / 1024))

    zip_path, count = make_zip(version)
    print('ZIP:  %s (%.1f КБ, файлов %d)' % (zip_path, os.path.getsize(zip_path) / 1024, count))
    return 0


if __name__ == '__main__':
    sys.exit(main())
