# Связка: задача → версия на Диске

> Соединяет `implement` + `code-review` + наш реальный процесс, доведённый до 3.6.43.
> Когда: задача сделана, пора выпускать. Кода не касается, порядок обязателен.

## 0. Перед началом

- Ветка = `arena/<id>`, база = актуальный `main`. Проверить: `git fetch origin && git log --oneline -1 origin/main`.
- Прочитать `AGENTS.md` §2 (запреты) и `docs/GLOSSARY.md` (термины).
- Если задача не сходится с критерием «цифры совпадают с сайтом» — уточнить до работы, а не после.

## 1. Код

1. Разведка, если участок незнакомый (>10 файлов): `rg` → таблица «файл / зачем / читать ли» → читать только нужное.
2. Баг → `diagnosing-bugs.md`. Фича → `tdd.md`, по одному шву за шаг.
3. Сборка: `cd app && python3 build.py`.
4. Затронутые наборы:
   ```bash
   cd app && PUPPETEER_SKIP_DOWNLOAD=1 npm i jsdom --no-save   # иначе postinstall тянет Chromium
   node test/<набор>.js
   ```
5. Полный прогон всех не-puppeteer наборов — **до нуля падений**. Падения разбирать, а не «списывать
   на старое»: если тест падал и раньше, нужен лог до правки, иначе это новая поломка.
6. Ревью по двум осям: `code-review.md`. Правки — отдельными коммитами.

## 2. Версия (шесть мест, иначе сборка уедет со старой версией)

| Файл | Что менять |
|---|---|
| `app/src/core.js` | `APP_CONFIG.version` |
| `app/ios-build/core.js` | то же значение (копия для хостинга) |
| `app/src/sw.js` | версия кэша service worker |
| `app/package.json` | `"version"` |
| `app/desktop/package.json` | `"version"` |
| `app/android-build/build_apk.sh` | `VERSION_CODE` +1 (только вверх) |
| `.github/workflows/build-apps.yml` | `default` версии |

Проверка: `grep -rn "3\.6\.4X" app/src/core.js app/ios-build/core.js app/src/sw.js app/package.json app/desktop/package.json`.

## 3. Журнал

Запись в `PROJECT-STATUS.md` (первая строка таблицы «Журнал»): что сделано, почему, что было не так,
какие тесты и сколько проверок. Писать фактами и числами; слова «оптимизировано» без числа — не писать.

## 4. Ветка → PR → merge

```bash
git add -A && git commit -m "3.6.44: <короткая суть>"
git push -u origin HEAD
gh pr create --fill
gh pr merge <N> --merge
```

- Если база устарела — **не** `git rebase origin/main` на чужой базе. Правильно:
  `git fetch origin main && git reset --soft origin/main && git commit` (один чистый коммит) → `git push -f`.
- `push -f` только в свою ветку `arena/*`, никогда в `main`.

## 5. Деплой воркера

После merge в `main` сам запускается `deploy-worker.yml`:

```bash
gh run list --workflow=deploy-worker.yml --limit 1
gh run view <run-id>            # без --log: из песочницы лог часто даёт EOF
```

`deploy-worker.yml` и `build-apps.yml` **нельзя параллелить** — второй перезапишет ветку `server-status`.

## 6. Сборки APK / EXE

```bash
gh workflow run build-apps.yml -f version=3.6.44 -f windows=true
gh run list --workflow=build-apps.yml --limit 1   # ждать completed / success
```

Артефакты складываются в ветку `server-status` → `artifacts/`:

```bash
git fetch origin server-status:refs/remotes/origin/server-status
git show origin/server-status:artifacts/POS-Kontrol-3.6.44.apk > /tmp/rel/POS-Kontrol-3.6.44.apk
```

## 7. Выдача пользователю

1. Проверить сборку изнутри (версия, лимиты, новая строка) — не доверять имени файла:
   `unzip -p <apk> 'assets/public/*.js' | grep -c "3.6.44"` или аналог.
2. `sha256sum` APK и EXE — обе цифры в отчёт.
3. Загрузить на Google Диск в папку релизов, сделать публичными (`reader`, `anyone`), дать ссылки.
4. Отчёт по формату `AGENTS.md` §6.

## 8. Если что-то упало

- Воркер: смотреть `gh run view <id>` (шаги), при EOF — повторить запрос, а не перезапускать деплой.
- `deploy-server.yml` падает на шаге «Создать базу D1» — известное, не блокирует релиз.
- Сборки: сначала лог шага «Собрать APK», чаще всего это SDK/keystore, а не код.
- Проверка «из песочницы `workers.dev` недоступен (exit 35)» — нормально, судить по run-статусу
  и по `/api/health` из Vercel-прокси.
