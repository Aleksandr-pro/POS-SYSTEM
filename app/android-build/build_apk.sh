#!/usr/bin/env bash
# ============================================================================
# POS Контроль — сборка APK без Gradle:
#   aapt2 (ресурсы) → javac (Java) → d8 (dex) → zip → zipalign → apksigner
# Требуется: JDK 17+, Android SDK build-tools (aapt2, d8, zipalign, apksigner),
#            platforms/android-34/android.jar
# ============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
PROJECT="$(cd "$ROOT/.." && pwd)"

if [ -z "${JAVA_HOME:-}" ]; then
  JAVA_HOME="$(ls -d /home/user/.cache/jdk/jdk-17* 2>/dev/null | head -1)"
fi
# SDK берём из окружения (в CI это $ANDROID_HOME), иначе — из домашнего кэша сборки
SDK="${ANDROID_SDK:-${ANDROID_HOME:-/home/user/.cache/android-sdk}}"

# Каталог build-tools и платформы ищем сами: в разных SDK они названы по-разному
# (android-14 против 34.0.0), а прибивать путь гвоздями — источник «не собирается».
if [ -z "${BT:-}" ]; then
  BT="$( (ls -d "$SDK"/android-* "$SDK"/build-tools/* 2>/dev/null || true) | sort -V | tail -1)"
fi
if [ -z "${PLATFORM:-}" ]; then
  PLATFORM="$( (ls -d "$SDK"/android-*/android.jar "$SDK"/platforms/android-*/android.jar 2>/dev/null || true) | sort -V | tail -1)"
fi
if [ -z "${BT:-}" ] || [ -z "${PLATFORM:-}" ]; then
  echo "Не найден Android SDK: BT='${BT:-}' PLATFORM='${PLATFORM:-}' (SDK=$SDK)" >&2
  exit 1
fi
BUILD="$ROOT/build"
OUT="$PROJECT/dist"
MIN_SDK=23
TARGET_SDK="${TARGET_SDK:-34}"
VERSION_NAME="${VERSION_NAME:-3.6.16}"
VERSION_CODE="${VERSION_CODE:-376}"

export PATH="$JAVA_HOME/bin:$PATH"

echo "== 1. Подготовка каталогов =="
rm -rf "$BUILD"
mkdir -p "$BUILD/gen" "$BUILD/classes" "$BUILD/dex" "$BUILD/apk" "$BUILD/assets/www" "$OUT"

echo "== 2. Копирование веб-части в assets =="
# index.html в APK — из web/ (отдельные файлы, без service worker)
cp -r "$PROJECT/web/." "$BUILD/assets/www/"
rm -f "$BUILD/assets/www/sw.js" "$BUILD/assets/www/manifest.json"
# индекс для WebView: убираем регистрацию service worker (не нужна и мешает file://)
python3 - "$BUILD/assets/www/index.html" <<'PY'
import re, sys
path = sys.argv[1]
html = open(path, encoding='utf-8').read()
html = re.sub(r'<script>\s*// Service worker.*?</script>', '', html, flags=re.S)
html = html.replace('<link rel="manifest" href="manifest.json">', '')
open(path, 'w', encoding='utf-8').write(html)
print('   index.html подготовлен для WebView')
PY

echo "== 2б. Манифест с нужной версией =="
# В AndroidManifest.xml версия прописана руками, а aapt2 --version-code/--version-name
# не перекрывают уже заданные атрибуты. Из-за этого новый APK выходил с тем же
# versionCode, что и старый, и Android отказывался его устанавливать.
python3 - "$ROOT/AndroidManifest.xml" "$BUILD/AndroidManifest.xml" "$VERSION_CODE" "$VERSION_NAME" <<'PATCH'
import re, sys
src, dst, code, name = sys.argv[1:5]
xml = open(src, encoding='utf-8').read()
xml = re.sub(r'android:versionCode="\d+"', 'android:versionCode="%s"' % code, xml, count=1)
xml = re.sub(r'android:versionName="[^"]*"', 'android:versionName="%s"' % name, xml, count=1)
open(dst, 'w', encoding='utf-8').write(xml)
print('   versionCode=%s versionName=%s' % (code, name))
PATCH

echo "== 3. aapt2: компиляция ресурсов =="
"$BT/aapt2" compile --dir "$ROOT/res" -o "$BUILD/res.zip"

echo "== 4. aapt2: линковка (манифест + ресурсы + assets) =="
# PACKAGE_SUFFIX даёт «второе» приложение рядом со старым (другой applicationId).
# Нужно для проверки: если такая копия ставится, значит сам APK целый, а проблема
# в конфликте с уже установленной версией.
RENAME_ARGS=()
if [ -n "${PACKAGE_SUFFIX:-}" ]; then
  RENAME_ARGS=(--rename-manifest-package "kz.poskontrol.app${PACKAGE_SUFFIX}")
  echo "   пакет: kz.poskontrol.app${PACKAGE_SUFFIX} (рядом со старым)"
fi
"$BT/aapt2" link \
  "${RENAME_ARGS[@]}" \
  -o "$BUILD/base.apk" \
  -I "$PLATFORM" \
  --manifest "$BUILD/AndroidManifest.xml" \
  -A "$BUILD/assets" \
  --java "$BUILD/gen" \
  --min-sdk-version $MIN_SDK \
  --target-sdk-version $TARGET_SDK \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION_NAME" \
  --auto-add-overlay \
  -v \
  "$BUILD/res.zip"

echo "== 5. javac: компиляция Java =="
find "$ROOT/src" "$BUILD/gen" -name "*.java" > "$BUILD/sources.txt"
javac -source 8 -target 8 -encoding UTF-8 \
  -bootclasspath "$PLATFORM:$BT/core-lambda-stubs.jar" \
  -classpath "$PLATFORM:$BT/core-lambda-stubs.jar" \
  -d "$BUILD/classes" \
  @"$BUILD/sources.txt" 2>&1 | grep -v "bootstrap class path\|source value 8\|target value 8\|deprecat" || true

echo "== 6. d8: dex =="
find "$BUILD/classes" -name "*.class" > "$BUILD/classes.txt"
"$BT/d8" --release --min-api $MIN_SDK --lib "$PLATFORM" --output "$BUILD/dex" @"$BUILD/classes.txt"

echo "== 7. Сборка APK =="
cp "$BUILD/base.apk" "$BUILD/unsigned.apk"
ls -l "$BUILD/dex" || true
if [ ! -f "$BUILD/dex/classes.dex" ]; then
  echo "ОШИБКА: d8 не создал $BUILD/dex/classes.dex — ставить такой APK нельзя"
  exit 1
fi
# Кладём dex через python: у zip на раннере это иногда проходило «молча»,
# и в APK оставался только base.apk от aapt2 без единого класса.
python3 - "$BUILD/unsigned.apk" "$BUILD/dex/classes.dex" <<'PYDEX'
import sys, zipfile
apk, dex = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(apk, 'a', zipfile.ZIP_STORED) as z:
    if 'classes.dex' in z.namelist():
        print('   classes.dex уже есть')
    else:
        z.write(dex, 'classes.dex')
        print('   classes.dex добавлен, записей:', len(z.namelist()))
PYDEX

echo "== 8. zipalign =="
"$BT/zipalign" -p -f 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"
python3 - "$BUILD/aligned.apk" <<'PYCHK'
import sys, zipfile
names = zipfile.ZipFile(sys.argv[1]).namelist()
assert 'classes.dex' in names, 'в aligned.apk нет classes.dex'
print('   проверка: classes.dex на месте, записей', len(names))
PYCHK

echo "== 9. Ключ для подписи =="
KEYSTORE="$ROOT/poskontrol.keystore"
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v \
    -keystore "$KEYSTORE" \
    -alias poskontrol \
    -keyalg RSA -keysize 2048 -validity 10950 \
    -storepass poskontrol2026 -keypass poskontrol2026 \
    -dname "CN=POS Kontrol, OU=Sales, O=POS Kontrol, L=Aktobe, ST=Aktobe, C=KZ" 2>&1 | tail -2
fi

echo "== 10. apksigner =="
APK_NAME="${APK_NAME:-POS-Kontrol-$VERSION_NAME${PACKAGE_SUFFIX:-}.apk}"
"$BT/apksigner" sign \
  --ks "$KEYSTORE" \
  --ks-key-alias poskontrol \
  --ks-pass pass:poskontrol2026 \
  --key-pass pass:poskontrol2026 \
  --min-sdk-version $MIN_SDK \
  --v1-signing-enabled true \
  --v2-signing-enabled true \
  --out "$OUT/$APK_NAME" \
  "$BUILD/aligned.apk"

echo "== 11. Проверка подписи =="
python3 - "$OUT/$APK_NAME" <<'PYFINAL'
import sys, zipfile
names = zipfile.ZipFile(sys.argv[1]).namelist()
if 'classes.dex' not in names:
    sys.exit('ОШИБКА: в подписанном APK нет classes.dex')
print('   финальная проверка: classes.dex в APK есть, записей', len(names))
PYFINAL
"$BT/apksigner" verify --verbose --print-certs "$OUT/$APK_NAME" | head -14

echo
echo "ГОТОВО: $OUT/$APK_NAME"
ls -lh "$OUT/$APK_NAME"
