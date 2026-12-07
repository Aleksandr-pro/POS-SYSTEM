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

# Ветку server-status пишут несколько workflow параллельно. Если файл успели
# изменить между чтением sha и записью, GitHub отвечает 409 — пробуем ещё раз
# со свежим sha, а не падаем.
publish() {
  local attempt sh
  for attempt in 1 2 3 4 5; do
    sh="$(api "repos/$REPO/contents/$NAME?ref=$BRANCH" --jq '.sha' 2>/dev/null || true)"
    if [ -n "${sh:-}" ] && [ "$sh" != "null" ]; then
      if api -X PUT "repos/$REPO/contents/$NAME" \
        -f message="обновление: $NAME ($(date -u +%FT%TZ))" \
        -f content="$CONTENT" -f branch="$BRANCH" -f sha="$sh" > /dev/null 2>&1; then
        echo "опубликовано: $NAME (обновление, попытка $attempt)"
        return 0
      fi
    else
      if api -X PUT "repos/$REPO/contents/$NAME" \
        -f message="публикация: $NAME ($(date -u +%FT%TZ))" \
        -f content="$CONTENT" -f branch="$BRANCH" > /dev/null 2>&1; then
        echo "опубликовано: $NAME (попытка $attempt)"
        return 0
      fi
    fi
    echo "попытка $attempt не удалась — ждём и повторяем ($NAME)"
    sleep $((attempt * 2))
  done
  echo "не удалось опубликовать $NAME после 5 попыток"
  return 1
}

publish
