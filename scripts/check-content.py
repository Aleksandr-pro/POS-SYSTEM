#!/usr/bin/env python3
"""Состав базы на сервере: сколько сотрудников и точек реально видит владелец.

Запускается из workflow check-server.yml после входа. Пишет /tmp/content.json
и печатает то же самое в лог прогона — логи Actions из песочницы не читаются,
поэтому всё важное дублируется в отчёт.

Использование:
  python3 scripts/check-content.py <url> [файл-с-токеном]
"""
import json
import sys
import urllib.error
import urllib.request


def main():
    url = (sys.argv[1] if len(sys.argv) > 1 else '').rstrip('/')
    token_path = sys.argv[2] if len(sys.argv) > 2 else '/tmp/token.txt'

    try:
        with open(token_path, encoding='utf-8') as handle:
            token = handle.read().strip()
    except Exception:
        token = ''

    out = {'note': 'не удалось прочитать состав базы'}

    if not token:
        out = {'note': 'вход не проходит: база не залита или пароли другие'}
    else:
        request = urllib.request.Request(
            url + '/api/bootstrap',
            headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/json'},
        )
        try:
            with urllib.request.urlopen(request, timeout=45) as response:
                code, body = response.status, response.read()
        except urllib.error.HTTPError as error:
            code, body = error.code, error.read()
        except Exception as error:  # сеть, таймаут
            code, body = -1, str(error).encode('utf-8')

        text = body.decode('utf-8', 'replace')
        try:
            data = json.loads(text)
        except Exception:
            data = None

        changes = (data or {}).get('changes') or {}
        users = changes.get('users') or []
        points = changes.get('points') or []
        logins = sorted([str(u.get('username')) for u in users if isinstance(u, dict)])
        out = {
            'http': code,
            'bytes': len(body),
            'users': len(users),
            'points': len(points),
            'logins': logins,
            'error': (data or {}).get('error') if isinstance(data, dict) else None,
        }
        if data is None:
            out['head'] = text[:600]
        if not isinstance(changes, dict) or not changes:
            out['note'] = 'bootstrap вернул пустой набор коллекций'

    with open('/tmp/content.json', 'w', encoding='utf-8') as handle:
        json.dump(out, handle, ensure_ascii=False, indent=2)
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
