# Сайт на Vercel — как включить

Приложение уже лежит готовым к хостингу: папка `app/ios-build/` (в ней `vercel.json`, `manifest.json`, `sw.js`,
service worker и иконки). Сайт и приложение — **один и тот же код**, разница только в способе доставки.

> Важно: локальная база в браузере своя, но **сервер синхронизации уже встроен** в приложение
> (`https://pos-kontrol-api.my-tt-accaunt235.workers.dev`), поэтому достаточно войти своим логином —
> и сайт, Android и iPhone показывают одни и те же продажи. Вводить адрес не нужно
> (подробно — `docs/cloudflare/ШАГИ-CLOUDFLARE.md`).

---

## Состояние: сайт работает ✅

| Параметр | Значение |
|---|---|
| Проект | **pos-kontrol** в Vercel (`prj_IEQMPm8LMvBZ7VoErqRAVMHXscqA`) |
| Адрес | **https://pos-kontrol.vercel.app** |
| Репозиторий | `Aleksandr-pro/POS-SYSTEM`, production-ветка `main` |
| Root Directory | `app/ios-build` (Framework — Other, сборка не нужна) |
| Версия на сайте | **3.5.5** — сервер встроен, сайт сам проксирует `/api` на Worker |
| Последний деплой | `dpl_9bLBgNSF2Ls1A3STyZT4MbCHdJ2d` (коммит `52c43b1`), статус READY; следующий — по коммиту 3.5.2 |
| Защита Vercel | выключена — `core.js` и `index.html` отдаются без входа |
| Автообновление | включено: каждый пуш в `main` пересобирает сайт за ~30 секунд |

Проверено: `https://pos-kontrol.vercel.app/core.js` отдаётся публично и содержит
`version: '3.5.1'` и `serverUrl: 'https://pos-kontrol-api.my-tt-accaunt235.workers.dev'`.

> Если Vercel когда-нибудь снова включит **Deployment Protection → Vercel Authentication**
> (показывает «Log in to Vercel»), выключается один раз:
> https://vercel.com/alexandrs-projects-40ccc9eb/pos-kontrol/settings/deployment-protection →
> **Vercel Authentication** → **Only Preview Deployments** (или **Disabled**) → **Save**.

### На iPhone / iPad

Открыть ссылку в Safari → «Поделиться» → «На экран „Домой“». Адрес сервера вводить не нужно:
он уже в приложении, достаточно войти своим логином.

---

## Если сайт придётся создавать заново (переезд, новый аккаунт)

Ниже — исторические варианты настройки. Сейчас всё уже сделано, читать нужно только
при пересоздании проекта.

## Вариант 1. Силами агента (нужен доступ GitHub-приложения)

Vercel не видит репозиторий, пока его GitHub-приложение не получило доступ. Это настройка на стороне GitHub:

1. Откройте https://github.com/settings/installations
2. У приложения **Vercel** → **Configure**
3. Раздел **Repository access** → **Only select repositories** → добавьте `Aleksandr-pro/POS-SYSTEM`
   (или выберите **All repositories**) → **Save**
4. Напишите в чат «доступ дал» — я создам проект и задеплою, пришлю ссылку.

После этого каждый пуш в `main` будет автоматически обновлять сайт.

## Вариант 2. Через панель Vercel (5 действий)

1. https://vercel.com/new → **Import Git Repository** → `Aleksandr-pro/POS-SYSTEM`
   (если проекта нет в списке — сделайте шаг 1–3 из варианта 1).
2. В блоке **Configure Project** откройте **Root Directory** → **Edit** → выберите `app/ios-build`.
3. Framework Preset: **Other**. Build Command и Output Directory оставьте пустыми
   (это статический сайт, собирать нечего).
4. **Deploy**.
5. Через 20–30 секунд появится ссылка вида `https://pos-kontrol-xxxx.vercel.app`.

## Вариант 3. Без GitHub вообще

Перетащите папку `app/ios-build` на https://vercel.com/new (drag & drop). Сайт заработает,
но автообновления при пушах не будет.

---

## Что получается в итоге

| Что | Как |
|---|---|
| Открыть в браузере | ссылка Vercel — работает на компьютере и телефоне, офлайн через service worker |
| «На экран Домой» на iPhone | Safari → Поделиться → На экран «Домой» (после установки приложение открывается без адресной строки) |
| Android | тем же способом из Chrome, либо APK из `builds/` |
| Общая база с телефоном | синхронизация Cloudflare (обязательна: локальные базы у сайта и приложения разные) |

## Технические детали хостинга

- `app/ios-build/vercel.json` — **прокси API**: `rewrites` отправляет `/api/:path*` на Worker
  (`https://pos-kontrol-api.my-tt-accaunt235.workers.dev`). Благодаря этому сайт и сервер живут на одном
  домене: нет CORS и нет зависимости от блокировки `workers.dev` в мобильных сетях. Проверка:
  `https://pos-kontrol.vercel.app/api/health` → `{"ok":true,…}`. Если прокси недоступен, приложение
  само повторяет запрос напрямую на Worker.
- `app/ios-build/vercel.json` — заголовки кэша: `sw.js` не кэшируется, `index.html` не кэшируется,
  остальное — с `X-Content-Type-Options: nosniff` и `Referrer-Policy`.
- `manifest.json` — `display: standalone`, `start_url: ./index.html`, иконки 192/512/maskable.
- `sw.js` — офлайн-кеш оболочки, версия кэша `pos-kontrol-v3.5.5` (меняется вместе с версией приложения,
  иначе браузер отдаст старую копию).
- Адрес API (`pos-kontrol-api…workers.dev`) **встроен в сборку** (`app/src/core.js` → `APP_CONFIG.serverUrl`),
  поэтому на сайте его вводить не нужно — сразу вход логином и паролем. Свой адрес можно указать
  в настройках, кнопка «Отключить» переводит устройство в локальный режим.
