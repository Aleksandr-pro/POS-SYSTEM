#!/usr/bin/env python3
"""Диагностика «почему продавец не видит остатки».

Скрипт разговаривает с живым сервером только на чтение: вход по логину и
`/api/sync` с пустым набором изменений. Ничего не пишет и не удаляет.

Что показывает:

1. Что лежит на сервере глазами владельца: точки (id → название), сколько
   строк остатков и какое количество приходится на каждую точку.
2. Что сервер реально отдаёт каждому продавцу: его точки, сколько товаров,
   строк остатков и продаж он получит при синхронизации.
3. Готовый вердикт по каждому продавцу: нет точки, точка удалена, остатков
   нет, данные не пришли.

Использование:
  python3 scripts/diag-seller-sees.py <url> [--json файл]
"""
import json
import sys
import urllib.error
import urllib.request
from collections import Counter

HEADERS = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': 'curl/8.5.0 POS-Control-Diag/1.0',
}

SELLERS = [
    ('yerkenaz_1', 'yerkenaz_1'), ('veronika_', 'veronika_'), ('alina', 'alina'),
    ('kamillagips', 'kamillagips'), ('aissulu_04', 'aissulu_04'), ('qaraqat', 'qaraqat'),
]
OWNER = ('owner', 'owner')


def call(url, path, body=None, token=None):
    data = None if body is None else json.dumps(body).encode('utf-8')
    request = urllib.request.Request(url.rstrip('/') + path, data=data, method='POST' if data else 'GET')
    for key, value in HEADERS.items():
        request.add_header(key, value)
    if token:
        request.add_header('Authorization', 'Bearer ' + token)
    try:
        with urllib.request.urlopen(request, timeout=45) as answer:
            return answer.status, json.loads(answer.read().decode('utf-8') or '{}')
    except urllib.error.HTTPError as err:
        try:
            payload = json.loads(err.read().decode('utf-8') or '{}')
        except Exception:
            payload = {}
        return err.code, payload
    except Exception as err:  # сеть
        return 0, {'error': str(err)}


def login(url, username, password):
    code, payload = call(url, '/api/login', {'username': username, 'password': password})
    return code, payload.get('token'), payload.get('user'), payload.get('error')


def snapshot(url, token):
    """Пустая синхронизация: сервер отдаёт всё, что положено этому аккаунту."""
    code, payload = call(url, '/api/sync', {'since': 0, 'changes': {}, 'deletions': {}}, token)
    return code, payload


def summary(payload):
    changes = payload.get('changes') or {}
    out = {}
    for collection, rows in changes.items():
        out[collection] = len(rows or [])
    out['hasMore'] = bool(payload.get('hasMore'))
    return out


def bootstrap_all(url, token, collection, limit=1000, max_pages=20):
    """Все записи коллекции через /api/bootstrap (постранично).

    Синхронизация отдаёт коллекции вперемешку и упирается в первую страницу —
    из-за этого отчёт раньше показывал «точек 0». Здесь тянем именно точки и
    сотрудников, чтобы видеть назначения.
    """
    out = []
    after, after_id = 0, ''
    for _ in range(max_pages):
        query = '/api/bootstrap?collection=%s&limit=%d' % (collection, limit)
        if after or after_id:
            query += '&after=%d&afterId=%s' % (after, after_id)
        code, payload = call(url, query, token=token)
        if code != 200:
            return out, code
        rows = ((payload.get('changes') or {}).get(collection)) or []
        out.extend(rows)
        nxt = payload.get('next') or {}
        if not payload.get('hasMore') or not nxt:
            break
        after, after_id = int(nxt.get('after') or 0), str(nxt.get('afterId') or '')
    return out, 200


def main():
    if len(sys.argv) < 2:
        print('укажите адрес сервера')
        return 2
    url = sys.argv[1]
    out_file = None
    if '--json' in sys.argv:
        out_file = sys.argv[sys.argv.index('--json') + 1]
    dump_user = None
    dump_file = '/tmp/seller-snapshot.json'
    if '--dump' in sys.argv:
        dump_user = sys.argv[sys.argv.index('--dump') + 1]
        if '--dump-file' in sys.argv:
            dump_file = sys.argv[sys.argv.index('--dump-file') + 1]

    report = {'server': url, 'owner': {}, 'sellers': []}

    # ---- владелец: состав сервера ----
    code, token, user, error = login(url, *OWNER)
    report['owner']['login'] = code
    if not token:
        report['owner']['error'] = error or 'вход не выполнен'
        print('владелец: вход не выполнен —', error)
    else:
        report['owner']['role'] = (user or {}).get('role')
        code, payload = snapshot(url, token)
        report['owner']['sync'] = code
        report['owner']['counts'] = summary(payload)
        changes = payload.get('changes') or {}
        # точки и сотрудников тянем отдельно: в синхронизации они попадают
        # не на первую страницу, и отчёт показывал пустой список
        points, points_code = bootstrap_all(url, token, 'points')
        users_boot, users_code = bootstrap_all(url, token, 'users')
        report['owner']['bootstrap'] = {'points': points_code, 'users': users_code}
        if not points:
            points = changes.get('points') or []
        point_names = {p.get('id'): p.get('name') for p in points}
        report['owner']['points'] = [{'id': p.get('id'), 'name': p.get('name'),
                                      'deleted': bool(p.get('deleted'))} for p in points]

        stock = changes.get('stock') or []
        per_point = {}
        for row in stock:
            point_id = row.get('pointId')
            bucket = per_point.setdefault(point_id, {'rows': 0, 'qty': 0})
            bucket['rows'] += 1
            bucket['qty'] += int(row.get('qty') or 0)
        report['owner']['stockPerPoint'] = [
            {'pointId': pid, 'point': point_names.get(pid) or '(точки нет в базе)',
             'rows': value['rows'], 'qty': value['qty']}
            for pid, value in sorted(per_point.items(), key=lambda kv: -kv[1]['rows'])
        ]

        dups = Counter((p.get('name') or '').strip().lower() for p in points)
        report['owner']['duplicatePointNames'] = {name: count for name, count in dups.items() if count > 1}

        users = users_boot or (changes.get('users') or [])
        people = []
        for row in users:
            ids = row.get('pointIds') or ([row.get('pointId')] if row.get('pointId') else [])
            people.append({
                'username': row.get('username'),
                'fullName': row.get('fullName'),
                'role': row.get('role'),
                'points': [point_names.get(pid) or '(точки нет)' for pid in ids],
                'pointIds': ids,
                'hasPassword': bool(row.get('pass')),
            })
        report['owner']['users'] = people

        products = changes.get('products') or []
        product_points = {}
        for row in products:
            ids = row.get('pointIds')
            if ids is None:
                key = '(нет pointIds)'
            elif not len(ids):
                key = '(пусто — виден всем)'
            else:
                key = 'по точкам'
            product_points[key] = product_points.get(key, 0) + 1
        report['owner']['productPointKinds'] = product_points
        report['owner']['productsWithStockLimited'] = sum(1 for row in products if row.get('stockLimited'))

        point_ids = set(point_names.keys())
        unknown = []
        per_point_products = {}
        for row in products:
            ids = row.get('pointIds') or []
            for pid in ids:
                if pid not in point_ids:
                    if len(unknown) < 10:
                        unknown.append({'product': row.get('name'), 'pointId': pid})
                    continue
                per_point_products[pid] = per_point_products.get(pid, 0) + 1
        report['owner']['productsPerPoint'] = [
            {'pointId': pid, 'point': point_names.get(pid), 'products': count}
            for pid, count in sorted(per_point_products.items(), key=lambda kv: -kv[1])
        ]
        report['owner']['productsWithUnknownPointIds'] = unknown
        report['owner']['productsWithUnknownPointIdsTotal'] = sum(
            1 for row in products
            if any(pid not in point_ids for pid in (row.get('pointIds') or []))
        )

        missing = []
        for row in users:
            ids = row.get('pointIds') or ([row.get('pointId')] if row.get('pointId') else [])
            if ids and not any(pid in point_names for pid in ids):
                missing.append({'user': row.get('username'), 'role': row.get('role'), 'pointIds': ids})
        report['owner']['usersWithLostPoints'] = missing

    # ---- продавцы: что реально отдаёт сервер ----
    # Каждому сотруднику с сервера пробуем войти с паролем = логин (правило заготовок).
    candidates = []
    for person in (report['owner'].get('users') or []):
        if person.get('role') in ('admin', 'dev'):
            continue
        if not person.get('username'):
            continue
        candidates.append(person['username'])
    if not candidates:
        candidates = [name for name, _ in SELLERS]
    seen = set()
    unique = []
    for name in candidates:
        if name in seen:
            continue
        seen.add(name)
        unique.append(name)

    print('\n%-18s %-4s %-30s %s' % ('логин', 'код', 'точки на сервере', 'что получит при синхронизации'))
    for username in unique:
        password = username
        item = {'username': username}
        code, token, user, error = login(url, username, password)
        item['login'] = code
        item['error'] = error
        if not token:
            item['verdict'] = 'вход не выполнен (пароль не совпадает с логином): ' + str(error)
            report['sellers'].append(item)
            print('%-18s %-4s %-30s %s' % (username, code, '—', item['verdict']))
            continue
        ids = (user or {}).get('pointIds') or []
        item['userPointIds'] = ids
        item['role'] = (user or {}).get('role')
        code, payload = snapshot(url, token)
        item['sync'] = code
        counts = summary(payload)
        item['counts'] = counts
        changes = payload.get('changes') or {}
        points = changes.get('points') or []
        item['points'] = [{'id': p.get('id'), 'name': p.get('name')} for p in points]
        stock_rows = changes.get('stock') or []
        item['stockPointIds'] = sorted({row.get('pointId') for row in stock_rows})
        item['stockRows'] = len(stock_rows)
        item['stockQty'] = sum(int(row.get('qty') or 0) for row in stock_rows)
        item['products'] = len(changes.get('products') or [])
        item['sales'] = len(changes.get('sales') or [])
        item['hasMore'] = bool(payload.get('hasMore'))

        if not ids:
            verdict = 'НЕТ НИ ОДНОЙ ТОЧКИ в аккаунте'
        elif not points:
            verdict = 'точки назначены, но сервер их не нашёл'
        elif not item['stockRows']:
            verdict = 'точка есть, остатков на ней нет'
        else:
            verdict = 'данные приходят: остатков %d строк / %d шт, товаров %d' % (
                item['stockRows'], item['stockQty'], item['products'])
        item['verdict'] = verdict
        report['sellers'].append(item)
        print('%-18s %-4s %-30s %s' % (
            username, code,
            ', '.join(p['name'] for p in item['points']) or '(нет)',
            verdict
        ))

    if dump_user:
        for item in report['sellers']:
            if item.get('username') == dump_user and item.get('login') == 200:
                code, token, _user, _error = login(url, dump_user, dump_user)
                if token:
                    _code, payload = snapshot(url, token)
                    with open(dump_file, 'w', encoding='utf-8') as handle:
                        json.dump(payload, handle, ensure_ascii=False)
                    print('\nснимок для', dump_user, 'сохранён:', dump_file)

    if out_file:
        with open(out_file, 'w', encoding='utf-8') as handle:
            json.dump(report, handle, ensure_ascii=False, indent=2)
    print('\n' + json.dumps({
        'точек на сервере': len(report['owner'].get('points') or []),
        'дубли названий точек': report['owner'].get('duplicatePointNames'),
        'остатки по точкам': report['owner'].get('stockPerPoint'),
        'товаров привязано к точкам': report['owner'].get('productsPerPoint'),
        'товары со ссылкой на несуществующие точки': report['owner'].get('productsWithUnknownPointIdsTotal'),
        'примеры таких товаров': report['owner'].get('productsWithUnknownPointIds'),
        'сотрудники с несуществующими точками': report['owner'].get('usersWithLostPoints'),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
