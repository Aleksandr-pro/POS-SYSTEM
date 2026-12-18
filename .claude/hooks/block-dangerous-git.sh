#!/usr/bin/env bash
# ============================================================================
# Блокировка опасных git-команд перед выполнением.
# Адаптация навыка «git-guardrails-claude-code» (AI Coding Skills) под этот
# репозиторий: в оригинале блокируется любой `git push`, у нас push в свою
# ветку разрешён, а запрещены только разрушительные варианты.
#
# Как работает: Claude Code передаёт JSON на stdin ({tool_input:{command:...}}).
# Код 0 — команда разрешена, код 2 — заблокирована (сообщение в stderr).
#
# Проверка:
#   echo '{"tool_input":{"command":"git push origin main"}}' | .claude/hooks/block-dangerous-git.sh
# ожидаемо: код 2 и сообщение BLOCKED.
# ============================================================================
set -u

INPUT=$(cat)
[ -z "$INPUT" ] && exit 0

CMD=$(printf '%s' "$INPUT" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    print("")
    sys.exit(0)
ti = data.get("tool_input") or {}
print(ti.get("command") or "")
' 2>/dev/null) || CMD=""

[ -z "$CMD" ] && exit 0

deny() {
  echo "BLOCKED: $1" >&2
  echo "Причина: команда разрушительна для общей истории. Разрешённый путь — в AGENTS.md §4." >&2
  exit 2
}

norm=$(printf '%s' "$CMD" | tr -s ' \t\n' ' ')

case "$norm" in
  # force push в любую ветку
  *"git push"*"--force"*) deny "force push ($CMD)" ;;
  *"git push -f "*)       deny "force push ($CMD)" ;;
  # удаление ветки на сервере
  *"git push"*"--delete"*) deny "удаление ветки на сервере ($CMD)" ;;
  *"git push"*":refs/heads/"*) deny "удаление ветки на сервере ($CMD)" ;;
  # прямой push в main/master — только через PR
  *"git push origin main"*|*"git push origin master"*) deny "прямой push в main ($CMD)" ;;
  # затирание незакоммиченных изменений
  *"git reset --hard"*|*"git checkout ."*|*"git checkout -- ."*|*"git restore ."*|*"git restore --staged ."*)
    deny "затирание рабочей копии ($CMD)" ;;
  # удаление неотслеживаемых файлов
  *"git clean -f"*|*"git clean -fd"*|*"git clean -df"*|*"git clean -xfd"*)
    deny "удаление неотслеживаемых файлов ($CMD)" ;;
  # удаление локальной ветки с коммитами
  *"git branch -D"*|*"git branch --delete --force"*) deny "удаление ветки с коммитами ($CMD)" ;;
  # снос stash
  *"git stash clear"*|*"git stash drop"*) deny "снос stash ($CMD)" ;;
esac

exit 0
