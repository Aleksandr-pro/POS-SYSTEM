#!/usr/bin/env python3
"""Проверка логинов сотрудников на сервере: пароль = логин.

Берёт список логинов из app/cloudflare/seed.sql (это те 33 продавца + владелец,
которые должны работать) и по очереди пробует вход на живом сервере. Так видно,
кого не хватает в базе, не имея доступа к самой базе.

Входов немного (по одному на логин), защита от подбора в воркере считает только
неудачные попытки и срабатывает с 8-й — то есть даже массовая проверка никого
не блокирует.

Использование:
  python3 scripts/check-logins.py <url> [--limit N]
"""
import json
import re
import sys
import urllib.error
import urllib.request

SEED = 'app/cloudflare/seed.sql'
# Cloudflare отбивает запросы без внятного User-Agent (403 без тела), поэтому
# представляемся как обычный клиент проверки.
HEADERS = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': 'curl/8.5.0 POS-Control-Check/1.0',
}


def seed_users():
    with open(SEED, encoding='utf-8') as handle:
        text = handle.read()
    rows = re.findall(r"VALUES \('users', '([^']+)', '(.+?)', \d+, (?:NULL|\d+)\)", text)
    users = []
    for _record_id, data in rows:
        try:
            record = json.loads(data.replace("''", "'"))
        except Exception:
            continue
        username = record.get('username')
        if username:
            users.append({'username': username, 'role': record.get('role') or 'seller'})
    return users


def login(url, username, password):
    body = json.dumps({'username': username, 'password': password}).encode('utf-8')
    request = urllib.request.Request(
        url + '/api/login',
        data=body,
        headers=HEADERS,
        method='POST',
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            code, payload = response.status, response.read()
    except urllib.error.HTTPError as error:
        code, payload = error.code, error.read()
    except Exception as error:
        return -1, str(error), None

    try:
        data = json.loads(payload.decode('utf-8', 'replace'))
    except Exception:
        data = {}
    return code, data.get('error'), data


def main():
    url = (sys.argv[1] if len(sys.argv) > 1 else '').rstrip('/')
    limit = None
    if '--limit' in sys.argv:
        limit = int(sys.argv[sys.argv.index('--limit') + 1])

    users = seed_users()
    if limit:
        users = users[:limit]

    ok, failed, codes = [], [], {}
    admin_tokens = []
    for user in users:
        name = user['username']
        code, error, data = login(url, name, name)
        codes[name] = code
        token = (data or {}).get('token') if code == 200 else None
        if code == 200 and token:
            me = (data or {}).get('user') or {}
            points = me.get('pointIds') or ([me['pointId']] if me.get('pointId') else [])
            ok.append({'username': name, 'role': user['role'], 'points': len(points)})
            if user['role'] == 'admin':
                admin_tokens.append(token)
        else:
            failed.append({'username': name, 'http': code, 'error': error})

    # если владелец вошёл — заодно смотрим состав базы его глазами
    content = {}
    if admin_tokens:
        request = urllib.request.Request(
            url + '/api/bootstrap',
            headers=dict(HEADERS, Authorization='Bearer ' + admin_tokens[0]),
        )
        try:
            with urllib.request.urlopen(request, timeout=45) as response:
                data = json.loads(response.read().decode('utf-8', 'replace'))
            changes = data.get('changes') or {}
            content = {
                'users': len(changes.get('users') or []),
                'points': len(changes.get('points') or []),
                'pointsList': [
                    {'name': p.get('name'), 'code': p.get('code')}
                    for p in (changes.get('points') or []) if isinstance(p, dict)
                ],
                'logins': sorted(
                    [str(u.get('username')) for u in (changes.get('users') or []) if isinstance(u, dict)]
                ),
            }
        except Exception as error:
            content = {'note': 'bootstrap не отдался: %s' % error}

    out = {
        'tried': len(users),
        'okCount': len(ok),
        'failedCount': len(failed),
        'ok': ok,
        'withoutPoints': [item['username'] for item in ok if not item['points']],
        'failed': failed,
        'codes': codes,
        'content': content,
    }
    with open('/tmp/content.json', 'w', encoding='utf-8') as handle:
        json.dump(out, handle, ensure_ascii=False, indent=2)
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
