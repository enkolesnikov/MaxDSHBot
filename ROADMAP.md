# Дорожная карта `dsh-max-notify`

Текущая версия: **1.16.0** (совместимость с DSH 0.4.0-rc.2).
Проверено на DSH **0.4.0-rc.2** (и на 0.3.0-rc.4, 0.2.3-alpha.2), Node 24.22+;
`engines.dsh` — `>=0.2.2-rc.1 <0.3.0-0 || >=0.3.0-rc.4 <0.4.0-0 || >=0.4.0-rc.2 <0.5.0-0`.

Цель: из «уведомлятора + пульта» сделать надёжный продукт: доставка без
потерь/дублей, approvals без зависаний, безопасные дефолты, полное управление
сессиями, стоимость/бюджет, production-транспорт, публикация.

## Статус

| Версия | Тема | Ключевой результат | Статус |
|---|---|---|---|
| **0.6** | Надёжность и безопасность | outbox, dedupe, глобальный лимитер, таймаут approvals, fail-closed, `/health`, manifest | ✅ реализовано |
| **0.7** | Полное управление | `/model`, `/rename`, `/fork`, `/compact`, `/plan` + review, `/search`, `/archive`, `/pin`, `/workspace`, кнопки-пресеты | ✅ реализовано |
| **0.8** | Стоимость и бюджет | read-only адаптер `cost-meter` ledger, `/budget`, стоимость в `/status` и дайджесте, алерты 80/100 % | ✅ реализовано |
| **0.9** | Production-транспорт и публикация | webhook через `webServer`, npm-пакет, locale/icon, GitHub release | ✅ реализовано |
| **1.0** | UX-продукт | reply-ветки, таблицы→файлы, `/schedules`, forwarded, `/settings` | ✅ реализовано (GUI-настройки/voice/native — 1.1) |
| **1.1** | GUI, голос, изображения | страница настроек в GUI, STT голосовых, нативные входящие изображения | ✅ реализовано |
| **1.2** | Голос и инструменты | TTS + `/say`, `/diff`, `/send`, live-настройки | ✅ реализовано |
| **1.3** | Автономные расписания | read-only/auto для `/schedules`, авто-approvals, audit | ✅ реализовано |
| **1.4** | UX-аудит | компактный вывод, 12 команд, тихие уведомления, feature-audit | ✅ реализовано |
| **1.5** | Брифинг и статус | `/brief`, компактный `/status`, деньги/склонения | ✅ реализовано |
| **1.6** | Аудит и hardening | rc.2 routes, allowlist, token hosts, durable webhook, 358 тестов | ✅ реализовано |
| **1.7** | Техдолг | config/forwarding modules, dead settings, state/outbox durability, CI matrix | ✅ реализовано |
| **1.8** | P1 аудита | webhook caps/redaction, path boundary, autonomy identity, outbox race, lifecycle, CI guard | ✅ реализовано |
| **1.9** | P2 аудита | дедупликация, LRU, наблюдаемость, лимитер/транспорт/конфиг, dryRun, teardown | ✅ реализовано |
| **1.10** | P2 финал | webhook-runtime/deliver/fs-safe, workspace store, 0700, warn-логи, CDN-тест | ✅ реализовано |
| **1.11** | MAX API 2026 | success:false, getMessage/getVideo, filename cap, admin-perms event | ✅ реализовано |
| **1.11.1** | Hotfix | settings API: отказ от `connection.requestRejection`, `auth: 'required'`, регрессионный тест | ✅ реализовано |
| **1.12** | Техдолг 24.11 | auth admission, polling poison, webhook resubscribe, outbox eviction, transport/state hardening | ✅ реализовано |
| **1.13** | Техдолг 24.11 (2) | atomic webhook drain, interactions timeout/audit, fs-safe symlinks+atomic heartbeat, settings version, diff bytes, voice cap | ✅ реализовано |
| **1.14** | Техдолг 24.11 (3) | limiter cap/O(n)/idle eviction, единый SETTINGS_KEYS, миграция тестовых фейков | ✅ реализовано |
| **1.14.1** | MAX API | `bot_added`/`bot_removed` без `user` (с 10.12.2026) | ✅ реализовано |
| **1.15** | DSH 0.3 | engines.dsh для 0.3.0-rc.4, webhook `auth: anonymous` | ✅ реализовано |
| **1.16** | DSH 0.4 | workspace environments, `workspaceId` на `/new`, `searchStream`, engines.dsh для 0.4.0-rc.2 | ✅ реализовано |
| 1.8+ | Backlog | полный распил `index.js`, observability, автопилот, Mini App, proxy, каталог | backlog |

## 0.6 — сделано

- Durable outbox с retry/backoff/TTL/priority и дедупликацией.
- Глобальный лимитер: 2 запроса/с на чат, 30/с глобально, critical-lane.
- Long polling at-least-once: marker после обработки, dedupe ключей обновлений.
- Таймаут approvals (120 с по умолчанию) и «запомнить для инструмента» (TTL 1 ч,
  только явный allowlist, audit).
- Fail-closed: без `allowedUserIds`/`allowedChatIds` интерактив выключен
  (`allowUnlistedUsers: true` — осознанный escape).
- `/health`, `/version`, `/ping`; health snapshot, heartbeat-файл, audit log,
  redaction токенов в логах, flood-protection входящих.
- Упаковка: `engines.dsh`, `dsh.manifestVersion`, repository/keywords,
  CHANGELOG; 161 тест, CI с `npm run check` + `npm test` + `npm pack --dry-run`.

## 0.7 — управление сессиями

1. `/model` через `sessionController.modelCatalog()` + `selectModel()`.
2. `/rename`, `/fork`, `/compact` (`commands.execute`), `/plan`/`/plan off`.
3. Карточка review плана: перехват `user-questions/request` с
   `intent.kind === 'plan-review'`, полный план `.md`-вложением + кнопки
   «Approve / Keep planning» + свободный фидбек.
4. `/sessions` с заголовками холодных сессий (`projections().values.title`),
   `/search`, `/archive`, `/pin`/`/unpin`, `/workspace` (list/create/switch).
5. `/approve` — политика approvals (`overrideOf`/`setPolicy`) с подтверждением.
6. Кнопки-пресеты под финальным ответом (`buttons.presets`).

## 0.8 — стоимость и бюджет

1. Read-only адаптер `$DSH_HOME/storages/cost-meter/ledger.json` (version 1,
   size cap, graceful degradation): сегодня/период, сессия, `config.currency`,
   `config.budget {enabled, amount, period, customStart, customEnd}`.
2. `/status` и `/budget` со стоимостью/процентом бюджета; строка в дайджесте.
3. Алерты ≥80 % и ≥100 % (один раз за период, с учётом `/mode`).

## 0.9 — production-транспорт и публикация

**Реализовано:** npm-пакет `dsh-max-notify@0.9.0`; webhook-транспорт
(`transport: webhook`, secret, durable queue, авто-подписка, CLI
`tools/webhook.mjs`); health; `icon.svg`, `locale/{en,zh,ru}.json`. Осталось:
заявка в внешний каталог плагинов (после релиза).

1. Webhook: `webServer.register('/max/webhook')`, secret constant-time, ack
   <1 с, очередь+dedupe, `POST/DELETE /subscriptions`, `update_types`,
   `bot_admin_permissions_changed`; nginx с LE-сертификатом уже проксирует 443.
2. npm publish `dsh-max-notify` (имя свободно): `engines.dsh`,
   `dsh.manifestVersion`, locale en/zh, icon, README-бейджи, GitHub release;
   заявка в каталог плагинов.
3. CI: `npm run check`, `npm test`, `npm pack --dry-run`.

## 1.0 — UX-продукт (реализовано)

1. ✅ Reply-ветки: якорь на сессию, ответы `link.reply`, маршрутизация reply.
2. ✅ Таблицы → `table-N.csv` + `table-N.md` (zero-dep).
3. ✅ `/schedules` (list/pause/resume/cancel, подтверждение).
4. ✅ Forwarded unwrap.
5. ✅ `/settings` (read-only снимок эффективных настроек).
6. ⏳ Перенесено в 1.1: GUI-страница настроек, голос STT/TTS, нативные
   входящие изображения.

## Практики, заложенные в дизайн

1. At-least-once + идемпотентность (OpenClaw MAX, MAX webhook retries).
2. Approvals без зависаний (MiMoCode: auto-reject по таймауту).
3. Scope approvals «запомнить для инструмента» (LinkGravity).
4. Сессии как ветки через reply (LinkGravity).
5. Таблицы — файлами (LinkGravity: image/CSV/MD; у нас zero-dep → CSV/MD).
6. Расписания и тихие проверки (LinkGravity).
7. Хранение секретов: env/файл/SecretRef, настройки — отдельным RPC-маршрутом.
8. Marketplace-метаданные: `manifestVersion`, `engines.dsh`, locale/icon.
9. Webhook-безопасность: constant-time secret, полная TLS-цепочка, ack <30 с.
10. Наблюдаемость: health, outbox depth, rate-limit waits, audit.

## Ссылки

- [MAX Agent Skill — webhooks/security](https://github.com/max-messenger/max-agents-skill)
- [MAX API changelog](https://dev.max.ru/docs-api/changelog-api)
- [LinkGravity](https://github.com/dev-sseul/linkgravity)
- [MiMoCode Telegram bot](https://github.com/morandot/mimocode-telegram-bot)
- [OpenClaw MAX channel](https://www.npmjs.com/package/@olegbalbekov/openclaw-max)
- [dsh-notify-plugin](https://www.npmjs.com/package/dsh-notify-plugin)
