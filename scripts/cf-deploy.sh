#!/usr/bin/env bash
# ============================================================================
# Сборка и публикация сервера POS Контроль на Cloudflare.
#
# Вызывается из Cloudflare Workers Builds (Workers & Pages → проект → Settings →
# Build → Deploy command: `bash scripts/cf-deploy.sh`) — Cloudflare сам выдаёт
# сборке доступ к аккаунту, токен в репозитории не нужен.
#
# Что делает:
#   1. находит базу D1 poskontrol-v2 (или создаёт);
#   2. вписывает её id в корневой wrangler.toml;
#   3. включает схему таблиц (схема идемпотентна);
#   4. заливает сотрудников и точки продаж (только недостающие записи);
#   5. публикует воркер.
#
# Если ключей Cloudflare в окружении нет — просто публикует код воркера,
# чтобы сборка не падала.
#
# Локальная проверка без сети: CF_DRY_RUN=1 bash scripts/cf-deploy.sh
# ============================================================================
set -euo pipefail

DB_NAME="${DB_NAME:-poskontrol-v2}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

WRANGLER="${WRANGLER:-npx --yes wrangler@4}"
DRY_RUN="${CF_DRY_RUN:-0}"

deploy_flags=""
if [ "$DRY_RUN" = "1" ]; then
  deploy_flags="--dry-run --outdir /tmp/cf-dry-out"
fi

echo "── POS Контроль: сервер ─────────────────────────────"
echo "папка: $ROOT"

# id базы из JSON-ответа wrangler d1 list
db_id() {
  $WRANGLER d1 list --json 2>/dev/null | node -e '
    let raw = "";
    process.stdin.on("data", (chunk) => { raw += chunk; });
    process.stdin.on("end", () => {
      try {
        const list = JSON.parse(raw);
        const name = process.argv[1];
        const found = (Array.isArray(list) ? list : []).find((row) => row.name === name);
        process.stdout.write(found ? (found.uuid || found.id || "") : "");
      } catch (err) { /* нет списка — считаем, что базы нет */ }
    });
  ' "$DB_NAME"
}

have_access() {
  if [ "$DRY_RUN" = "1" ]; then return 1; fi
  $WRANGLER whoami > /dev/null 2>&1
}

if ! have_access; then
  echo "Ключей Cloudflare нет — публикую только код воркера."
  echo "(базу, схему и сотрудников заливает Cloudflare Workers Builds или GitHub Actions)"
  $WRANGLER deploy $deploy_flags
  exit 0
fi

echo "── 1. База D1 ──────────────────────────────────────"
DB_ID="$(db_id || true)"
if [ -z "$DB_ID" ]; then
  echo "базы $DB_NAME нет — создаю"
  $WRANGLER d1 create "$DB_NAME" || true
  for attempt in 1 2 3 4 5 6; do
    sleep 3
    DB_ID="$(db_id || true)"
    [ -n "$DB_ID" ] && break
  done
fi
if [ -z "$DB_ID" ]; then
  echo "Не удалось получить id базы $DB_NAME — публикую только код."
  $WRANGLER deploy $deploy_flags
  exit 0
fi
echo "база $DB_NAME: $DB_ID"

echo "── 2. Привязка к воркеру ───────────────────────────"
node scripts/patch-wrangler.mjs "$DB_ID" wrangler.toml

echo "── 3. Схема таблиц ─────────────────────────────────"
if [ "$DRY_RUN" = "1" ]; then
  echo "(пропуск: CF_DRY_RUN=1)"
else
  $WRANGLER d1 execute "$DB_NAME" --remote --file=app/cloudflare/schema.sql --yes
fi

echo "── 4. Сотрудники и точки продаж ────────────────────"
if [ "$DRY_RUN" = "1" ]; then
  echo "(пропуск: CF_DRY_RUN=1)"
elif [ -f app/cloudflare/seed.sql ]; then
  $WRANGLER d1 execute "$DB_NAME" --remote --file=app/cloudflare/seed.sql --yes
else
  echo "seed.sql нет — генерирую из таблицы сотрудников"
  node app/cloudflare/seed.mjs \
    --secret "${JWT_SECRET:-SML4TNto907sFUakoF9J8OOyOPLlCWFSxaSUqZOR1WumEtQg}" \
    --admin-login "${POS_ADMIN_LOGIN:-owner}" \
    --admin-password "${POS_ADMIN_PASSWORD:-owner}" \
    --out seed.tmp.sql
  $WRANGLER d1 execute "$DB_NAME" --remote --file=seed.tmp.sql --yes
  rm -f seed.tmp.sql
fi

if [ "$DRY_RUN" != "1" ]; then
  echo "── 5. Сколько сотрудников в базе ───────────────────"
  $WRANGLER d1 execute "$DB_NAME" --remote --yes \
    --command "SELECT COUNT(*) AS users FROM records WHERE collection='users' AND deleted_at IS NULL" || true
fi

echo "── 6. Публикация воркера ───────────────────────────"
$WRANGLER deploy $deploy_flags

echo "── Готово ──────────────────────────────────────────"
echo "Проверка: https://pos-kontrol-api-v2.my-tt-accaunt235.workers.dev/api/health"
