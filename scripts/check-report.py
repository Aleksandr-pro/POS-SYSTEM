#!/usr/bin/env python3
"""Собирает отчёт о состоянии сервера из файлов, которые положили шаги workflow.

Использование:
  python3 scripts/check-report.py json      → /tmp/report.json
  python3 scripts/check-report.py summary   → markdown для Step Summary
"""
import json
import sys


def load(path, fallback):
    try:
        with open(path, encoding='utf-8') as handle:
            return json.load(handle)
    except Exception:
        return fallback


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else 'json'

    status = load('/tmp/status.json', {})
    status['content'] = load('/tmp/content.json', {'note': 'нет данных'})
    status['site'] = load('/tmp/site.json', {})

    if mode == 'summary':
        health = status.get('health') or {}
        content = status.get('content') or {}
        rows = [
            ('health HTTP', status.get('healthHttp')),
            ('ok / версия', '%s / %s' % (health.get('ok'), health.get('version'))),
            ('сотрудников в базе (health)', health.get('users')),
            ('вход alina', status.get('loginAlinaHttp')),
            ('вход owner', '%s (%s)' % (status.get('loginOwnerHttp'), status.get('ownerRole'))),
            ('логинов проверено', content.get('tried')),
            ('вход прошёл', content.get('okCount')),
            ('вход не прошёл', content.get('failedCount')),
            ('записей о сотрудниках', (content.get('content') or {}).get('users', content.get('users'))),
            ('точек продаж', (content.get('content') or {}).get('points', content.get('points'))),
            ('сайт: пользователей', (status.get('site') or {}).get('users')),
            ('сайт: база подключена', (status.get('site') or {}).get('db')),
        ]
        lines = ['## Сервер: ' + str(status.get('url')), '', '| Что | Значение |', '|---|---|']
        for name, value in rows:
            lines.append('| %s | %s |' % (name, value))
        failed = content.get('failed') or []
        if failed:
            lines.append('')
            lines.append('Не пустило: ' + ', '.join('%s (%s)' % (f.get('username'), f.get('http')) for f in failed))
        if content.get('note'):
            lines.append('')
            lines.append('> ' + str(content['note']))
        print('\n'.join(lines))
        return

    with open('/tmp/report.json', 'w', encoding='utf-8') as handle:
        json.dump(status, handle, ensure_ascii=False, indent=2)
    print(json.dumps(status, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
