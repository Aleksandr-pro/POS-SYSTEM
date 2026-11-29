# Сервер POS Контроль на Cloudflare

Воркер на Cloudflare Workers + база D1. Один файл кода, без зависимостей.

| Файл | Что это |
|---|---|
| `worker.js` | весь API: вход, регистрация, синхронизация, пользователи, пароли |
| `schema.sql` | таблицы `records`, `meta`, `audit_log` |
| `seed.mjs` | генератор SQL с сотрудниками (хеши паролей считаются как в воркере) |
| `seed.sql` | готовый результат `seed.mjs`: 33 сотрудника + владелец + 5 точек |
| `wrangler.toml` | конфиг для ручного `wrangler deploy` из этой папки |

## Два способа развернуть

**1. Из GitHub, силами Cloudflare** (без токенов):

```
Workers & Pages → Create → Import a repository → POS-Kontrol
Deploy command: bash scripts/cf-deploy.sh
```

Скрипт сам создаёт базу `poskontrol-v2`, вписывает её ID в корневой
`wrangler.toml`, включает `schema.sql`, заливает `seed.sql` и публикует воркер.
Токен в репозитории не нужен — Cloudflare выдаёт доступ своей сборке.

**2. GitHub Actions** (`.github/workflows/deploy-server.yml`) — делает то же самое,
но автоматически: создаёт базу, схему, сотрудников, секрет, деплой и проверку
входа. Нужен секрет `CLOUDFLARE_API_TOKEN` в Settings → Secrets → Actions.

Подробно: [../../docs/cloudflare/НОВЫЙ-СЕРВЕР.md](../../docs/cloudflare/НОВЫЙ-СЕРВЕР.md)

## Проверки

```bash
cd app
npm run test:seed     # генератор базы: логины, id, хеши, кавычки в CSV
npm run test:server   # адрес сервера и прокси сайта
```

## Адреса

| | |
|---|---|
| Воркер | `pos-kontrol-api-v2` |
| База | `poskontrol-v2`, привязка `DB` |
| Секрет | `JWT_SECRET` (в корневом `wrangler.toml` в `[vars]`) |
| Проверка | `GET /api/health` |
