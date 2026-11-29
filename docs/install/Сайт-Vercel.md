# Сайт на Vercel — как включить

Приложение уже лежит готовым к хостингу: папка `app/ios-build/` (в ней `vercel.json`, `manifest.json`, `sw.js`,
service worker и иконки). Сайт и приложение — **один и тот же код**, разница только в способе доставки.

> Важно: данные в браузере хранятся **отдельно от телефона** (у каждого сайта своя локальная база).
> Чтобы сайт, Android и iPhone видели одни и те же продажи, включите синхронизацию:
> Настройки → Сервер и синхронизация → адрес `https://pos-kontrol-api.my-tt-accaunt235.workers.dev`
> (подробно — `docs/cloudflare/ШАГИ-CLOUDFLARE.md`).

---

## Состояние на 29.11.2026

Проект в Vercel уже создан: **pos-kontrol** (`prj_IEQMPm8LMvBZ7VoErqRAVMHXscqA`),
подключён к репозиторию `Aleksandr-pro/POS-SYSTEM`, ветка production — `main`,
**Root Directory — `app/ios-build`**, Framework — Other.
Осталось получить первый рабочий деплой (см. варианты ниже).

---

## Вариант 1. Я делаю сам (нужен один клик от вас)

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

- `app/ios-build/vercel.json` — заголовки кэша: `sw.js` не кэшируется, `index.html` не кэшируется,
  остальное — с `X-Content-Type-Options: nosniff` и `Referrer-Policy`.
- `manifest.json` — `display: standalone`, `start_url: ./index.html`, иконки 192/512/maskable.
- `sw.js` — офлайн-кеш оболочки, версия кэша `pos-kontrol-v3.5.0` (меняется вместе с версией приложения,
  иначе браузер отдаст старую копию).
- Адрес API (`pos-kontrol-api…workers.dev`) в код не зашит — он вводится в настройках на каждом устройстве.
