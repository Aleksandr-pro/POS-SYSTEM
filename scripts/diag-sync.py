#!/usr/bin/env python3
"""Почему синхронизация отвечает «Внутренняя ошибка сервера».

Только чтение: вход по логину и пустая синхронизация (changes = {}).
Печатает код ответа и полный текст ошибки, включая поле details,
которое приложение раньше не показывало.

Использование:
  python3 scripts/diag-sync.py <url> [--json файл]
"""
import json
import sys
import urllib.error
import urllib.request

HEADERS = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': 'curl/8.5.0 POS-Control-Diag/1.0',
}


def call(url, path, body=None, token=None):
    data = None if body is None else json.dumps(body).encode('utf-8')
    request = urllib.request.Request(url.rstrip('/') + path, data=data, method='POST' if data else 'GET')
    for key, value in HEADERS.items():
        request.add_header(key, value)
    if token:
        request.add_header('Authorization', 'Bearer ' + token)
    try:
        with urllib.request.urlopen(request, timeout=60) as answer:
            raw = answer.read().decode('utf-8', 'replace')
            try:
                return answer.status, json.loads(raw or '{}'), raw
            except Exception:
                return answer.status, {'raw': raw[:500]}, raw
    except urllib.error.HTTPError as err:
        raw = err.read().decode('utf-8', 'replace')
        try:
            return err.code, json.loads(raw or '{}'), raw
        except Exception:
            return err.code, {'raw': raw[:500]}, raw
    except Exception as err:
        return 0, {'error': str(err)}, str(err)


def main():
    if len(sys.argv) < 2:
        print('укажите адрес сервера')
        return 2
    url = sys.argv[1]
    out_file = None
    if '--json' in sys.argv:
        out_file = sys.argv[sys.argv.index('--json') + 1]

    report = {'server': url}

    code, health, _ = call(url, '/api/health')
    report['health'] = {'status': code, 'body': health}
    print('health:', code, json.dumps(health, ensure_ascii=False)[:200])

    code, login, _ = call(url, '/api/login', {'username': 'owner', 'password': 'owner'})
    token = login.get('token')
    report['login'] = {'status': code, 'error': login.get('error')}
    print('вход owner:', code, login.get('error') or 'ок')

    if token:
        code, body, raw = call(url, '/api/sync', {'since': 0, 'changes': {}, 'deletions': {}}, token)
        changes = (body.get('changes') or {}) if isinstance(body, dict) else {}
        report['sync'] = {
            'status': code,
            'error': body.get('error'),
            'details': body.get('details'),
            'counts': {key: len(value or []) for key, value in changes.items()},
            'raw': raw[:800] if code >= 400 else None,
        }
        print('синхронизация:', code,
              '| ошибка:', body.get('error'),
              '| details:', body.get('details'))
        if changes:
            print('данные пришли:', report['sync']['counts'])

        # хранилище снимков: 404 на несуществующий ключ = хранилище подключено
        code_photo, photo, raw_photo = call(url, '/api/photos/p:' + 'a' * 64, None, None)
        report['photos'] = {'status': code_photo, 'body': photo if code_photo < 400 else raw_photo[:200]}
        print('хранилище снимков:', code_photo, '(404 — подключено, 501 — нет)')

        # дешёвый пинг: две строки из индексов вместо сотен
        code_ping, ping, raw_ping = call(url, '/api/ping', None, token)
        report['ping'] = {'status': code_ping, 'body': ping if code_ping < 400 else raw_ping[:400]}
        print('пинг:', code_ping, json.dumps(ping, ensure_ascii=False)[:200] if code_ping < 400 else raw_ping[:200])

        # повторный запрос — так видно, ошибка постоянная или разовая
        code2, body2, _ = call(url, '/api/sync', {'since': 0, 'changes': {}, 'deletions': {}}, token)
        report['syncRepeat'] = {'status': code2, 'error': body2.get('error'), 'details': body2.get('details')}
        print('повтор:', code2, body2.get('error') or 'ок')

    if out_file:
        with open(out_file, 'w', encoding='utf-8') as handle:
            json.dump(report, handle, ensure_ascii=False, indent=2)
    return 0


if __name__ == '__main__':
    sys.exit(main())
