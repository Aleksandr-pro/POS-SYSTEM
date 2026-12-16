#!/usr/bin/env python3
"""Проверка хранилища снимков: загрузка и выдача.

Загружает крошечную картинку, скачивает её по полученной ссылке и сравнивает
байты. Одинаковый снимок всегда получает один и тот же ключ, поэтому повторные
прогоны не занимают место.

Использование:
  python3 scripts/diag-photos.py <url> [--json файл]
"""
import base64
import json
import sys
import urllib.error
import urllib.request

HEADERS = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': 'curl/8.5.0 POS-Control-Diag/1.0',
}

# 1×1 пиксель, PNG — самый маленький осмысленный снимок
PIXEL = base64.b64encode(bytes.fromhex(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4'
    '890000000a49444154789c6360000002000154a24f5f0000000049454e44ae42'
    '6082'
)).decode('ascii')


def call(url, path, body=None, token=None):
    data = None if body is None else json.dumps(body).encode('utf-8')
    request = urllib.request.Request(url.rstrip('/') + path, data=data, method='POST' if data else 'GET')
    for key, value in HEADERS.items():
        request.add_header(key, value)
    if token:
        request.add_header('Authorization', 'Bearer ' + token)
    try:
        with urllib.request.urlopen(request, timeout=60) as answer:
            return answer.status, answer.read(), dict(answer.headers)
    except urllib.error.HTTPError as err:
        return err.code, err.read(), dict(err.headers or {})
    except Exception as err:
        return 0, str(err).encode('utf-8'), {}


def main():
    if len(sys.argv) < 2:
        print('укажите адрес сервера')
        return 2
    url = sys.argv[1]
    out_file = None
    if '--json' in sys.argv:
        out_file = sys.argv[sys.argv.index('--json') + 1]

    report = {'server': url}

    # хранилище проверяется без входа: несуществующий ключ → 404 (есть), 501 (нет)
    fake = 'p:' + 'a' * 64
    code, raw, _ = call(url, '/api/photos/' + fake, None, None)
    report['storage'] = {'status': code, 'body': raw[:120].decode('utf-8', 'replace')}
    print('хранилище (без входа):', code, '(404 — подключено, 501 — нет)')

    code, raw, _ = call(url, '/api/login', {'username': 'owner', 'password': 'owner'})
    token = None
    try:
        token = json.loads(raw.decode('utf-8', 'replace')).get('token')
    except Exception:
        pass
    report['login'] = {'status': code, 'ok': bool(token)}
    print('вход owner:', code, 'ок' if token else raw[:120])

    if not token:
        print('без входа проверка невозможна')
    else:
        data_url = 'data:image/png;base64,' + PIXEL
        code, raw, _ = call(url, '/api/photos', {'data': data_url}, token)
        body = {}
        try:
            body = json.loads(raw.decode('utf-8', 'replace'))
        except Exception:
            body = {'raw': raw[:200]}
        report['upload'] = {'status': code, 'key': body.get('key'), 'url': body.get('url')}
        print('загрузка:', code, body.get('key') or body)

        photo_url = body.get('url')
        if photo_url:
            code, raw, headers = call(photo_url, '')
            same = raw == base64.b64decode(PIXEL)
            report['download'] = {
                'status': code,
                'bytes': len(raw),
                'sameBytes': same,
                'contentType': headers.get('Content-Type') or headers.get('content-type'),
                'cache': headers.get('Cache-Control') or headers.get('cache-control'),
            }
            print('скачивание:', code, 'байт:', len(raw), 'совпадает:', same,
                  'кеш:', report['download']['cache'])

        # повторная загрузка того же снимка: ключ должен совпасть
        code2, raw2, _ = call(url, '/api/photos', {'data': data_url}, token)
        try:
            key2 = json.loads(raw2.decode('utf-8', 'replace')).get('key')
        except Exception:
            key2 = None
        report['dedupe'] = {'sameKey': bool(key2) and key2 == body.get('key'), 'status': code2}
        print('повтор того же снимка:', code2, 'тот же ключ:', report['dedupe']['sameKey'])

    if out_file:
        with open(out_file, 'w', encoding='utf-8') as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
    return 0


if __name__ == '__main__':
    sys.exit(main())
