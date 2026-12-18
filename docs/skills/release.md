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
5. **Телефонный аудит** — до сборки APK:
   ```bash
   cd app && node test/phone-audit.js     # 63 проверки, ~25 с
   ```
   Проверяет то, что увидит продавец: приход → сверка склада → касса, продажа, точные суммы,
   изоляция точек, только свои чеки в кассе, 10 разделов админа, PWA-файлы сайта.
   Отдельно: `node test/seller-cash.js` (16 проверок) и `node test/time-point.js` (15 проверок).
6. Полный прогон всех не-puppeteer наборов — **до нуля падений**. Падения разбирать, а не «списывать
   на старое»: если тест падал и раньше, нужен лог до правки, иначе это новая поломка.
7. Ревью по двум осям: `code-review.md`. Правки — отдельными коммитами.

## 2. Версия (5 файлов; в `src/` версию не пишем)

| Файл | Что менять |
|---|---|
| `app/build.py` | `VERSION` — главный источник, подставляется в `core.js` и `sw.js` при сборке |
| `app/package.json` | `"version"` |
| `app/desktop/package.json` | `"version"` |
| `app/android-build/build_apk.sh` | `VERSION_CODE` +1 (только вверх) и `VERSION_NAME` |
| `.github/workflows/build-apps.yml` | `default` версии |

`app/src/core.js` и `app/src/sw.js` намеренно хранят старое значение: сборка перезаписывает его.
Поэтому проверять надо **результат**, а не исходники:

```bash
cd app && python3 build.py
grep -o "version: '[^']*'" dist/index.html | head -1          # ожидаем новую версию
grep -o "pos-kontrol-v[0-9.]*" ios-build/sw.js | head -1     # ожидаем новую версию
unzip -p /tmp/POS-Kontrol-X.apk assets/www/core.js | grep -o "3\.6\.[0-9]*" | head -1
```

Расхождение версий в `src/` и в сборке — **не баг**, но расхождение `dist` / `ios-build` / APK —
баг сборки.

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

## 6б. Уведомление об обновлении (`version.json`)

С 3.6.46 сборка кладёт на сайт файл `version.json` — по нему телефонные копии узнают,
что вышла новая версия (подробно: [../обновление-приложения.md](../обновление-приложения.md)).

- Файл создаётся в `build.py` (`write_manifest`) и попадает в `web/` → `ios-build/`.
  Руками его не правим: номер версии берётся из `VERSION`.
- Ссылку на APK для Диска держим в `app/release-links.json` (`apk` → id файла, `notes` → «что нового»).
  Нет записи — берётся постоянный адрес файла из ветки `server-status`.
- После выкладки файлов на Диск: вписать id, `python3 build.py`, закоммитить
  `release-links.json` и `ios-build/version.json`.
- Проверка механизма: `node test/update-notice.js` (35 проверок).
