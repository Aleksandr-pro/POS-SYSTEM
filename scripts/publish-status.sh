#!/usr/bin/env bash
# Публикует файл в ветку server-status через GitHub API.
#
# Нужен, потому что логи прогонов Actions из песочницы не скачиваются —
# а файл в ветке читается обычным git fetch.
#
# Использование: GITHUB_TOKEN=… scripts/publish-status.sh <файл> [имя в ветке]
set -uo pipefail

FILE="$1"
NAME="${2:-$(basename "$FILE")}"
REPO="${GITHUB_REPOSITORY:-Aleksandr-pro/POS-SYSTEM}"
BRANCH="server-status"

if [ ! -f "$FILE" ]; then
  echo "нет файла $FILE — публикую заглушку"
  FILE="$(mktemp)"
  echo "файл не создан" > "$FILE"
fi

api() { gh api "$@"; }

if ! api "repos/$REPO/git/ref/heads/$BRANCH" > /dev/null 2>&1; then
  BASE_SHA="$(api "repos/$REPO/git/ref/heads/main" --jq '.object.sha' 2>/dev/null)"
  if [ -n "${BASE_SHA:-}" ]; then
    api -X POST "repos/$REPO/git/refs" -f ref="refs/heads/$BRANCH" -f sha="$BASE_SHA" > /dev/null 2>&1 || true
  fi
fi

CONTENT="$(base64 -w0 "$FILE")"
EXISTING="$(api "repos/$REPO/contents/$NAME?ref=$BRANCH" --jq '.sha' 2>/dev/null || true)"

if [ -n "${EXISTING:-}" ] && [ "$EXISTING" != "null" ]; then
  api -X PUT "repos/$REPO/contents/$NAME" \
    -f message="обновление: $NAME ($(date -u +%FT%TZ))" \
    -f content="$CONTENT" -f branch="$BRANCH" -f sha="$EXISTING" \
    && echo "опубликовано: $NAME (обновление)" \
    || echo "не удалось опубликовать $NAME (обновление)"
else
  api -X PUT "repos/$REPO/contents/$NAME" \
    -f message="публикация: $NAME ($(date -u +%FT%TZ))" \
    -f content="$CONTENT" -f branch="$BRANCH" \
    && echo "опубликовано: $NAME" \
    || echo "не удалось опубликовать $NAME"
fi
