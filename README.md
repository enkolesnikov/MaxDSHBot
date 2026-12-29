<div align="center">
  <img src="docs/banner.svg" alt="dsh-max-notify — DSH → MAX messenger bridge" width="100%"/>
</div>

<h1 align="center">dsh-max-notify</h1>

<p align="center">
  <b>Последний ответ агента — в MAX. Пульт управления, approvals, стоимость и наблюдаемость — оттуда же.</b><br/>
  Плагин для <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> ·
  мессенджер <a href="https://max.ru">MAX</a> · ноль runtime-зависимостей
</p>

<p align="center">
  <a href="https://github.com/enkolesnikov/MaxDSHBot/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/enkolesnikov/MaxDSHBot/ci.yml?branch=main&label=tests&logo=github&style=flat-square"/></a>
  <a href="https://www.npmjs.com/package/dsh-max-notify"><img alt="npm" src="https://img.shields.io/npm/v/dsh-max-notify?style=flat-square&label=npm"/></a>
  <a href="https://www.npmjs.com/package/dsh-max-notify"><img alt="npm downloads" src="https://img.shields.io/npm/dm/dsh-max-notify?style=flat-square&label=downloads"/></a>
  <a href="https://github.com/enkolesnikov/MaxDSHBot/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/enkolesnikov/MaxDSHBot?style=flat-square&label=release"/></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/enkolesnikov/MaxDSHBot?style=flat-square"/></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="DSH" src="https://img.shields.io/badge/DSH-0.4.x-6C5CE7?style=flat-square"/></a>
  <a href="https://max.ru"><img alt="MAX" src="https://img.shields.io/badge/MAX-messenger-8B5CF6?style=flat-square"/></a>
  <img alt="Tests" src="https://img.shields.io/badge/tests-618%20passed-2ecc71?style=flat-square"/>
  <a href="https://nodejs.org"><img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A520-339933?style=flat-square&logo=nodedotjs&logoColor=white"/></a>
  <img alt="Runtime dependencies" src="https://img.shields.io/badge/runtime%20deps-0-brightgreen?style=flat-square"/>
  <a href="https://github.com/enkolesnikov/MaxDSHBot/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/enkolesnikov/MaxDSHBot?style=flat-square"/></a>
</p>

<p align="center">
  <a href="#быстрый-старт">Быстрый старт</a> ·
  <a href="#что-умеет">Возможности</a> ·
  <a href="#команды-в-max">Команды</a> ·
  <a href="#архитектура">Архитектура</a> ·
  <a href="#конфигурация">Конфигурация</a> ·
  <a href="ROADMAP.md">Roadmap</a> ·
  <a href="dsh-max-notify/CHANGELOG.md">Changelog</a>
</p>

---

> [!NOTE]
> Плагин ставится в web-профиль DSH через `link:` и переживает перезагрузки:
> состояние (маркер polling, outbox, дедуп-ключи, health) лежит вне репозитория,
> в `$DSH_HOME/max-notify/`. Доступ — только по allowlist, интерактив
> fail-closed. Всё, что агент пишет, уходит на серверы MAX — для чувствительных
> сессий используйте `enabled: false` или `dryRun: true`.

## Что умеет

| | Возможность | Что даёт |
|---|---|---|
| 💬 | **Ответы агента** | Один MAX-месседж на ход (`turn/end`), чанкинг 4000 символов, картинки и файлы `present` вложениями, входящие файлы из MAX → `max-inbox/` |
| 🕹 | **Пульт** | Двусторонний чат, 13 команд в меню (включая `/brief`) + скрытые (`/plan`, `/workspace`, `/approve`, `/diff`, `/send`, `/say`…), инлайн-кнопки, live-прогресс |
| 🔐 | **Approvals** | Подтверждения и вопросы из MAX с гонкой MAX↔GUI, таймаутом, «запомнить для инструмента», audit-логом |
| 👀 | **Наблюдатель** | Subagent/job/goal/error, TODO-прогресс, режимы молчания, тихие часы, ежедневный дайджест |
| 🛡 | **Надёжность** | Durable outbox, at-least-once polling с дедупом, глобальный лимитер, health/heartbeat, redaction секретов |
| 💰 | **Стоимость** | Read-only интеграция с `dsh-cost-meter`: `/budget`, cost-строки в `/status` и дайджесте, алерты 80/100 % |

## Архитектура

```mermaid
flowchart LR
  subgraph DSH["DeepSeek Harness (web profile)"]
    EV["session/event<br/>turn/end · assistant/message"]
    W["approval / user-questions<br/>waterfalls"]
    CM["commands · planMode<br/>workspaceRegistry · sessionController"]
    LEDGER[("cost-meter<br/>ledger.json")]
  end

  subgraph PLUGIN["dsh-max-notify"]
    NOTIFY["notify + format"]
    BOT["bot · commands · cards"]
    INTER["interactions<br/>approve / questions"]
    OUTBOX["outbox · limiter"]
    HEALTH["health · audit · redact"]
    COST["cost adapter"]
  end

  MAX[("MAX Bot API<br/>platform-api2.max.ru")]

  EV --> NOTIFY --> OUTBOX --> MAX
  BOT <-->|long polling / replies| MAX
  W --> INTER --> BOT
  CM --> BOT
  LEDGER --> COST --> BOT
  OUTBOX --> HEALTH
  PLUGIN -->|"0 runtime deps · node builtins"| DSH
```

Плагин не форкает DSH и не патчит ядро: он использует штатные швы
`session/event`, waterfall-события approvals/questions, `sessionController`,
`commands`, `planMode`, `workspaceRegistry` и read-only ledger `dsh-cost-meter`.

## Быстрый старт

### Установка из npm (рекомендуется)

```bash
dsh plugin --profile web add dsh-max-notify
```

### Из git-чекаута (для разработки)

```bash
git clone https://github.com/enkolesnikov/MaxDSHBot.git
cd MaxDSHBot

cp .env.example .env && chmod 600 .env   # MAX_BOT_TOKEN=..., MAX_CHAT_ID=...
node dsh-max-notify/tools/pair.mjs       # узнать chat_id: нажать Start в диалоге с ботом
node dsh-max-notify/tools/send-test.mjs "проверка"

./dsh-max-notify/install.sh              # профиль web (или: ./install.sh tui)
```

Оба способа добавляют пакет в `dsh.profile.bundles`, а его
`cordis.patch.yml` вставляет строку `max-notify`. Пакет:
[npmjs.com/package/dsh-max-notify](https://www.npmjs.com/package/dsh-max-notify).

<details>
<summary><b>Приватная конфигурация (не коммитить)</b></summary>

`botTokenFile` / `chatId` / `allowedUserIds` — в собственном
`$DSH_HOME/profiles/<p>/cordis.patch.yml`, как override строки с тем же `id`:

```yaml
- id: max-notify
  config:
    botTokenFile: /path/to/MaxDSHBot/.env
    chatId: 123456789
    allowedUserIds: [987654321]
```

Конфиг в override **заменяет объект целиком**. В репозитории нет ни токенов,
ни chat/user id.

</details>

## Команды в MAX

В меню MAX — ровно 13 команд (это же число проверяется тестами):

| Команда | Действие |
|---|---|
| `/help` | Справка; `/help all` — все команды, включая скрытые |
| `/status` | Сессия, модель, папка, стоимость, бюджет |
| `/brief` | Брифинг: что работает, что ждёт, деньги, расписания |
| `/stop` | Остановить текущий ход |
| `/sessions` | Список сессий (включая холодные — с заголовками) |
| `/use N` | Переключить активную сессию |
| `/new [папка]` | Новая сессия (папка создаётся) |
| `/model [N\|provider/model]` | Каталог моделей и переключение |
| `/mode [all\|errors\|mute]` | Режим уведомлений |
| `/mute [30m\|2h]` | Тишина на время |
| `/budget` (`/cost`) | Стоимость и бюджет из `dsh-cost-meter` |
| `/schedules` | Список задач, пауза/возобновление |
| `/health` | Диагностика: polling, outbox, лимитер |

Скрыты из меню, но работают (полный список — `/help all`):

| Команда | Действие |
|---|---|
| `/current` | Алиас `/status`; `/unmute` — алиас `/mode all` |
| `/version`, `/ping` | Версия и round-trip (дублируют `/health`) |
| `/rename <название>`, `/fork`, `/compact` | Переименовать / ответвить / сжать историю |
| `/plan`, `/plan off`, `/plan status` | Режим плана; review плана приходит файлом `plan.md` с кнопками |
| `/search <текст>` | Поиск по содержимому сессий |
| `/archive`, `/pin`, `/unpin` | Архивировать текущую / закрепить / открепить (сессию DSH, не сообщение MAX) |
| `/workspace [N\|add <path>]` | Рабочие папки; папка для следующих `/new` |
| `/approve` | Политика подтверждений `ask`/`never` (двухшаговое подтверждение) |
| `/schedules mode N inherit\|read-only\|auto` | Политика автономности задачи |
| `/settings`, `/digest` | Снимок настроек, дайджест сейчас |
| `/say <текст>`, `/diff [--staged]`, `/send <путь>` | TTS, git-diff и отправка файлов |

Текст без `/` уходит агенту как следующее сообщение. Под финальным ответом —
кнопки «Продолжить», «Стоп», «Открыть GUI» и настраиваемые пресеты.

## Webhook (production-транспорт)

По умолчанию работает long polling. Для production можно включить webhook —
MAX будет сам присылать обновления на публичный HTTPS-эндпоинт:

```yaml
- id: max-notify
  config:
    transport: webhook
    webhookPath: /max/webhook
    webhookPublicUrl: https://example.com/max/webhook
    webhookSecret: ${MAX_NOTIFY_WEBHOOK_SECRET}   # 32–256 символов [A-Za-z0-9_-]
    webhookAutoSubscribe: true
```

1. `webServer.register` добавляет точный маршрут в уже работающий DSH HTTP-сервер
   (nginx с Let's Encrypt терминирует 443 и проксирует на DSH).
2. MAX проверяет TLS-цепочку, домен и secret-заголовок; каждое обновление
   сначала сохраняется в durable-очередь `state.json`, потом отвечаем `200`.
3. Обработка идемпотентная (общий dedupe с polling), при сбое — `503`, MAX
   повторит; после 8 часов неудач отписка автоматическая.
4. Подписка управляется автоматически (`GET/POST /subscriptions`), вручную:
   `node tools/webhook.mjs status|subscribe|unsubscribe --env ../.env`.

Если webServer/secret/public URL не сконфигурированы, плагин откатывается на
long polling и пишет warning в лог. Официальная документация MAX:
[webhooks](https://dev.max.ru/docs-api/methods/POST/subscriptions).

## Совместимость с DSH

- Поддерживаются DSH 0.2.2-rc.1+ (0.2.x), 0.3.0-rc.4+ (0.3.x) и 0.4.0-rc.2+
  (0.4.x); проверено на **0.4.0-rc.2**, **0.3.0-rc.4** и **0.2.3-alpha.2**.
  На 0.4 пути workspace берутся из `workspaceRegistry.environments.mainDirectory()`,
  `/new` передаёт `workspaceId` (а не `cwd`), поиск использует
  `sessionController.searchStream` (fallback на `search` для 0.2/0.3).
  На 0.3+ webhook-маршрут объявляет `auth: 'anonymous'` (аутентификация по
  MAX-секрету в обработчике).

## MAX API 2026

Платформа MAX заметно изменилась в 2026: домен `platform-api2.max.ru` и
сертификат Минцифры (19.07.2026), токен только в заголовке `Authorization`,
удалённый `GET /chats` (июнь 2026), HTTPS-only webhook без самоподписанных
сертификатов (25.05.2026), ошибки `HTTP 200` с `success: false` и полем `code`
(ноябрь 2026), лимиты загрузок и resumable upload, `PATCH /me/commands`,
Comments API, `description` в `PATCH /chats/{id}`, `disable_link_preview` в
`POST /answers`, 30 rps, OpenAPI-схема и официальный MAX Agent Skill.

В v1.11 плагин выровнен по этим изменениям:

- `HTTP 200` + `success:false` — ошибка (`MaxApiError` с `code`/`message`), а не
  успех; проверка общая для всех JSON-ответов клиента.
- Клиент получил `getMessage(messageId)` (`GET /messages/{messageId}`) и
  `getVideo(videoToken)` (`GET /videos/{videoToken}`).
- Имя загружаемого файла обрезается до 200 символов с сохранением расширения.
- `bot_admin_permissions_changed` (только webhook) — `warn`-лог и запись в health.

Полный разбор с датами, ссылками и таблицами «что плагин уже делает» / «что
осознанно не используется» — [docs/max-api-2026.md](docs/max-api-2026.md).

## Техдолг 1.10

- P2 закрыт полностью: `index.js` 2018→1711 строк (на 1.10; в 1.11.1 — 1705),
  модули webhook-runtime/deliver/fs-safe, единое хранилище workspace,
  0700-каталоги, warn-логи, тест-фейки, CDN-тест.
- 618 тестов на Node 20/22/24 (текущее дерево; на 1.10 было 515).

## Техдолг 1.9

- P2 аудита 17.11: дедупликация, LRU-кэши, наблюдаемость, лимитер,
  транспорт, конфиг/валидация, dryRun, teardown-тесты, CI TLS-контроль.
- 618 тестов на Node 20/22/24 (текущее дерево; на 1.9 было 490).

## Техдолг 1.8

- P1 аудита 17.11: webhook-лимиты и redaction, граница путей deliverables,
  строгий матчинг автономии, гонка outbox, lifecycle/HMR, CI-guard утечек.
- 618 тестов на Node 20/22/24 (текущее дерево; на 1.8 было 435).

## Техдолг 1.7

- `index.js` 2051 → 1870 строк: config и forwarding вынесены в модули.
- Удалена мёртвая HTML-страница настроек (~360 строк).
- State/outbox: future-schema guard, fsync, corrupt-бэкапы, 0600/0700.
- CI: Node 20/22/24, actions pinned by SHA; транспортные контрактные тесты
  (38) на локальном HTTPS; всего 400 тестов на 1.7.

## Аудит 1.6: rc.2, безопасность, надёжность

- **DSH 0.2.2-rc.2:** webhook/settings поднимаются через `ctx.inject` после
  активации `webServer`; fallback polling и health-диагностика вместо тихого
  404/405.
- **Безопасность:** allowlist на всех исходящих путях; токен не уходит на
  не-MAX хосты/редиректы; webhook secret ≥32 символов; GUI не меняет
  STT/TTS endpoint; файлы 0600/0700.
- **Надёжность:** durable save webhook-очереди до 200, dead-letter для poison
  updates, in-flight dedupe, отдельный `stopPolling`, outbox без дублей.

## Брифинг и статус (v1.5)

- **`/brief`** — компактный брифинг: что работает, что ждёт решения, деньги,
  ближайшие расписания. В меню теперь 13 команд.
- **`/status`** стал короче: title ≤30 символов, папка basename, деньги с двумя
  знаками; если сессия дороже «сегодня», пишется «сессия всего».
- Исправлены русские склонения в брифинге/дайджесте.

## UX-аудит (v1.4)

- **13 команд в меню** (было 31; `/brief` добавил 13-ю в v1.5); `/help` ≤450 символов, полный список — `/help all`.
- **Компактный заголовок** `🕒 20:03 · Название`; старый подробный режим —
  `messageStyle: detailed`.
- **Тише по умолчанию**: subagent/job/goal/TODO-уведомления выключены; остаются
  финальные ответы, ошибки, approvals/questions и бюджетные алерты.
- Approval-карточка без callId; результат одной строкой; GUI-ответы не создают
  отдельную карточку; job/subagent/goal — одна строка; digest — «брифинг».
- Продвинутые команды (`/diff`, `/send`, `/approve`, `/workspace`, `/say`, …)
  скрыты из меню, но работают; аудит и причины — в
  [docs/ux.md](docs/ux.md).

## Автономные расписания (v1.3)

- **`/schedules mode N inherit|read-only|auto`** — политика для конкретной
  задачи. `read-only` разрешает только чтение и отклоняет запись/команды;
  `auto` разрешает всё (только после подтверждения), `inherit` — обычные
  approvals.
- Решения принимаются автоматически во время запуска по расписанию, без
  карточки в MAX; пишутся в audit (`kind: autonomy`).
- `auto`/`read-only` переживают reload, отображаются в `/schedules`;
  сопоставление — по target/involved session, для `new` — по заголовку и
  свежей delivery-записи.

## Голос и инструменты (v1.2)

- **`/say <текст>`** — озвучить текст; **авто-TTS** коротких финальных ответов
  (`voiceTts`, `voiceTtsMode: off|short|always`) через OpenAI-совместимый
  `/audio/speech`; аудио уходит отдельным сообщением, ошибки TTS не мешают тексту.
- **`/diff [--staged] [путь]`** — git diff папки сессии файлом `diff.patch`.
- **`/send <путь>`** — отправить файл из папки сессии; выход за cwd запрещён,
  лимит 25 МиБ, тип вложения по расширению.
- **Настройки применяются без рестарта**: mode/дайджест/тихие часы/reply-ветки/
  таблицы/TTS/approvals и др. — через GUI; transport/секреты — после перезагрузки.

## GUI-настройки, голос, нативные изображения (v1.1)

- **Страница настроек в GUI**: DSH → Plugins → `dsh-max-notify` — форма для
  режима, дайджеста, тихих часов, reply-веток, таблиц, файлов, голоса, таймаутов.
  Правки сохраняются в `$DSH_HOME/max-notify/config.json` (0600) и применяются
  после перезагрузки строки; секреты (токены/ключи) страница не показывает.
- **Нативные входящие изображения**: картинки из MAX передаются агенту
  image-партами, с текстовым fallback, если модель/route не принимает images.
- **Голосовая расшифровка (STT)**: опциональный OpenAI-совместимый endpoint;
  аудио из MAX расшифровывается и уходит агенту текстом.
- TTS, multi-chat и внешний каталог — в 1.2.

## Reply-ветки, таблицы, расписания (v1.0)

- **Reply-ветки**: первый ответ сессии становится якорем, следующие приходят
  реплаями к нему; ответ пользователя на любой ответ уходит в исходную сессию.
  Якоря/mid→session переживают reload.
- **Таблицы → файлы**: markdown-таблицы дополнительно уходят как `table-N.csv`
  и `table-N.md`, текст ответа заменяется плейсхолдером (MAX не рендерит таблицы).
- **`/schedules`**: список задач, `pause`/`resume N`, `cancel N` с подтверждением.
- **Forwarded-сообщения** из MAX разворачиваются и передаются агенту.
- **`/say`**, **`/diff`**, **`/send`** — озвучка, git-diff и отправка файлов.
- **`/schedules mode N ...`** — автономный режим задачи (read-only/auto).
- **`/settings`**: снимок эффективных настроек (transport, режим, allowlist,
  таймауты, фичи) без секретов.
- Полный GUI-редактор настроек, голос и нативные входящие изображения — в 1.1.

## Надёжность и безопасность

- **Durable outbox** — финальные ответы и уведомления переживают недоступность MAX и reload; retry с backoff, TTL, приоритеты, дедуп по `session:turn:seq`.
- **At-least-once polling** — marker сдвигается после обработки; обработанные update-id сохраняются, повторная доставка не дублирует промпты.
- **Лимитер** — 2 запроса/с на чат, 30/с суммарно; approvals/ошибки идут critical-каналом.
- **Fail-closed** — без `allowedUserIds`/`allowedChatIds` команды, approvals и polling выключены; уведомления работают. `allowUnlistedUsers: true` — осознанный escape.
- **Approvals** — таймаут 120 с, «запомнить» только для явного `approvalRememberTools`, audit `$DSH_HOME/max-notify/audit.jsonl` (0600).
- **Health/redaction** — `/health`, heartbeat-файл, redaction токенов в логах, rate-limit входящих.

## Конфигурация

<details>
<summary><b>Все ключи (cordis.patch.yml / override профиля)</b></summary>

| Ключ | По умолчанию | Смысл |
|---|---|---|
| `botToken` / `botTokenFile` | env `MAX_BOT_TOKEN` | токен бота или файл с `MAX_BOT_TOKEN=...` |
| `chatId` / `userId` | env `MAX_CHAT_ID` | получатель (чат/диалог или user_id) |
| `format` | `markdown` | `markdown` / `html` / текст |
| `notify` | `true` | push-уведомления |
| `disableLinkPreview` | `true` | отправляется **query-параметром** (требование MAX) |
| `includeHeader` / `includeTitle` / `includeSessionId` | `true` / `true` / `false` | заголовок сообщения и сессии |
| `messageStyle` | `compact` | `compact` (`🕒 20:03 · title`) или `detailed` (старый DSH-заголовок) |
| `includeSubagents` | `false` | пересылать и дочерние агент-сессии |
| `allowedUserIds` / `allowedChatIds` | env `MAX_ALLOWED_USER_IDS` / `..._CHAT_IDS` | allowlist получателя, fail-closed |
| `skipReasons` | `[interrupted, forked]` | окончания хода, которые не пересылаются |
| `maxChars` | `3800` | предохранитель (жёсткий лимит API — 4000) |
| `enabled` / `dryRun` | `true` / `false` | выключатель / только лог |
| `requestTimeoutMs` / `maxRetries` / `minIntervalMs` | `15000` / `3` / `600` | транспорт |
| `notifyOnStart` | `false` | одноразовое «плагин подключён» в MAX |
| `polling` / `pollTimeoutSec` | `true` / `25` | long polling `GET /updates` (один поллер на токен) |
| `interactive` | `true` | приём сообщений/кнопок и команды |
| `approvalChannel` / `questionChannel` | `both` | `both` (MAX + GUI гонка), `max`, `gui` |
| `buttons` / `buttonsPresets` / `webUrl` | `true` / `[]` / env `DSH_WEB_URL` | кнопки, пресеты, ссылка на GUI |
| `progress` / `progressDelayMs` / `progressThrottleMs` / `typing` | `true` / `2500` / `2000` / `true` | live-карточка прогресса |
| `deliverables` | `true` | отправлять файлы из `present` вложениями |
| `forwardImages` / `forwardToolImages` / `maxImages` | `true` / `true` / `4` | картинки из ответа и tool-результатов |
| `receiveFiles` / `inboxDir` | `true` / `<cwd>/max-inbox` | приём файлов из MAX |
| `maxIncomingFiles` / `maxIncomingBytes` | `4` / `25 MiB` | лимиты входящих |
| `registerCommands` / `greetOnStart` | `true` / `true` | меню команд MAX и приветствие по Start |
| `newSessionDir` | — | папка для `/new` (по умолчанию — папка активной сессии) |
| `notifySubagents` / `notifyJobs` / `notifyGoals` | `false` | уведомления о событиях (тихие по умолчанию) |
| `notifyErrors` / `todoProgress` | `true` / `false` | ошибки, TODO-прогресс (по умолчанию выключен) |
| `quietHours` | — | `{start: '23:00', end: '08:00'}` — без push ночью |
| `digestEnabled` / `digestTime` | `false` / `21:00` | ежедневный дайджест |
| `mode` | `all` | стартовый режим: `all`, `errors`, `mute` |
| `stateFile` | `$DSH_HOME/max-notify/state.json` | marker, сессии, health, dedupe-ключи |
| `outboxEnabled` / `outboxMaxItems` / `outboxTtlHours` | `true` / `200` / `48` | durable-очередь |
| `ratePerChatPerSecond` / `rateGlobalPerSecond` | `2` / `30` | глобальный лимитер |
| `approvalTimeoutMs` | `120000` | таймаут approvals, `0` — ждать бесконечно |
| `questionTimeoutMs` | `approvalTimeoutMs` | таймаут вопросов агента, `0` — без таймера (pending всё равно чистится на dispose) |
| `approvalRememberTools` / `approvalRememberMs` | `[]` / `3600000` | «запомнить» только для явных инструментов |
| `allowUnlistedUsers` | `false` | интерактив без allowlist (небезопасно) |
| `incomingPerMinute` / `incomingBurst` | `30` / `10` | защита от флуда |
| `auditLog` / `auditFile` | `true` / `$DSH_HOME/max-notify/audit.jsonl` | аудит решений |
| `heartbeatFile` | — | JSON здоровья для мониторинга |
| `costMeterEnabled` / `costMeterFile` | `true` / `$DSH_HOME/storages/cost-meter/ledger.json` | read-only адаптер стоимости |
| `budgetAlertEnabled` / `budgetAlertThresholds` | `true` / `[80, 100]` | алерты бюджета (раз за период) |
| `transport` | `polling` | `polling` или `webhook` |
| `webhookPath` / `webhookPublicUrl` | `/max/webhook` / — | маршрут и публичный HTTPS URL |
| `webhookSecret` | env `MAX_NOTIFY_WEBHOOK_SECRET` | secret-заголовок MAX (обязателен для webhook) |
| `webhookUpdateTypes` | message_created,… | список типов обновлений для подписки |
| `webhookAutoSubscribe` / `webhookRemoveOnStop` | `true` / `false` | авто-подписка/отписка MAX |
| `webhookQueueMax` | `200` | durable-очередь входящих webhook-обновлений |
| `threads` | `true` | reply-ветки сессий (якорь + маршрутизация ответов) |
| `tableFiles` / `tableMaxFiles` | `true` / `4` | markdown-таблицы → CSV/MD файлами |
| `nativeIncomingImages` | `true` | входящие картинки — нативными image-партами |
| `voiceTranscribe` / `voiceEndpoint` / `voiceApiKey` | `false` / — / env `MAX_NOTIFY_VOICE_API_KEY` | STT для голосовых MAX |
| `insecureVoiceEndpoint` | `false` | разрешить `http:` STT-endpoint (только отладка; ключ пойдёт открытым текстом) |
| `readOnlyNetwork` | `false` | разрешить `web_search`/`web_fetch` в read-only расписаниях |
| `voiceApiKeyFile` / `voiceModel` / `voiceLanguage` | — / `whisper-1` / — | ключ из файла, модель и язык STT |
| `settingsPage` / `settingsFile` | `true` / `$DSH_HOME/max-notify/config.json` | GUI-настройки (overlay, 0600) |
| `voiceTts` / `voiceTtsMode` | `false` / `short` | авто-TTS (off/short/always) |
| `voiceTtsEndpoint` / `voiceTtsApiKey` | env `MAX_NOTIFY_TTS_*` | OpenAI-совместимый TTS |
| `voiceTtsVoice` / `voiceTtsModel` / `voiceTtsMaxChars` | `alloy` / `gpt-4o-mini-tts` / `600` | голос, модель, лимит |
| `fileSendAllowOutside` | `false` | разрешить `/send` вне cwd сессии |
| `autonomyEnabled` | `true` | авто-политики для расписаний |

</details>

## Структура

<details>
<summary><b>Файлы плагина</b></summary>

| Путь | Что это |
|---|---|
| `dsh-max-notify/index.js` | cordis-плагин: конфиг, проводка, сессии, дедуп финала |
| `lib/transport.mjs` | MAX Bot API на `node:https` + встроенный Russian Trusted CA |
| `lib/bot.mjs` | long polling, команды, маршрутизация, flood protection |
| `lib/interactions.mjs` | approvals/questions, план-review, гонка MAX↔GUI |
| `lib/progress.mjs` | live-карточка и typing |
| `lib/deliverables.mjs`, `lib/incoming.mjs` | файлы в обе стороны |
| `lib/outbox.mjs`, `lib/limits.mjs` | durable-очередь и лимитер |
| `lib/state.mjs`, `lib/health.mjs`, `lib/audit.mjs`, `lib/redact.mjs` | состояние, health, аудит, секреты |
| `lib/cost-meter.mjs` | read-only ledger `dsh-cost-meter` |
| `lib/webhook.mjs` | webhook-обработчик, secret, подписка MAX |
| `lib/tables.mjs` | markdown-таблицы → CSV/MD |
| `lib/schedules.mjs` | `/schedules`: список, пауза, удаление |
| `lib/media.mjs` | входящие изображения → native image parts |
| `lib/voice.mjs` | опциональная STT-расшифровка аудио |
| `lib/settings.mjs` | GUI-настройки: валидация, overlay, JSON API |
| `lib/tts.mjs` | TTS-синтез, очистка текста, endpoint/key |
| `lib/workspace-tools.mjs` | git diff и безопасная отправка файлов |
| `lib/autonomy.mjs` | политики автономных расписаний и матчинг |
| `client/client.js` | клиентская страница настроек (без сборки) |
| `lib/observer.mjs`, `lib/policy.mjs` | события, дайджест, режимы, алерты бюджета |
| `certs/ca-chain.pem` | Russian Trusted Sub CA + Root CA |
| `test/` | 618 тестов (`node --test`) |
| `tools/` | `pair.mjs`, `send-test.mjs`, `smoke.mjs`, `webhook.mjs` |

</details>

## Ограничения

<details>
<summary><b>Что важно знать</b></summary>

- Пересылается только финальный текст хода, не стрим и не tool-шаги.
- MAX markdown не поддерживает списки/таблицы: `- пункт` отрисуется текстом.
- Fail-closed: без allowlist интерактив выключен (уведомления идут). `allowUnlistedUsers: true` открывает бота всем, кто знает чат.
- Long polling — **один поллер на токен**; `tools/pair.mjs` конкурирует с плагином за события. Для production MAX рекомендует webhook (публичный HTTPS :443); включается через `transport: webhook`, см. раздел «Webhook» выше.
- Approvals по умолчанию истекают через 120 с; `approvalTimeoutMs: 0` — ждать бесконечно (pending чистится на dispose). Вопросы используют `questionTimeoutMs`, иначе `approvalTimeoutMs`.
- Outbox гарантирует **at-least-once**: редкий повтор возможен при сбое между отправкой и записью ключа; типовые reload/батч закрыты дедупом.
- Один `chatId` на строку `max-notify`; для нескольких получателей — отдельные профили/патчи.
- Бюджет и алерты работают только когда Budget включён в настройках `dsh-cost-meter`.

</details>

## Проверка

```bash
cd dsh-max-notify && npm test          # 618 unit tests
npm run check                          # синтаксис всех модулей
node tools/smoke.mjs --env ../.env     # read-only: GET /me, state, outbox
node tools/send-test.mjs "проверка"    # реальная отправка
```

TLS-цепочка проверена `openssl verify` (leaf → Russian Trusted Sub CA → Root CA);
живая отправка — HTTP 200 с `mid`, markdown-разбор подтверждён `GET /messages`.

## Документация

- [ROADMAP.md](ROADMAP.md) — статус версий 0.6 → 1.11.1 и дальнейшие планы.
- [CHANGELOG.md](dsh-max-notify/CHANGELOG.md) — история версий.
- [SECURITY.md](SECURITY.md) — секреты, allowlist, аудит.
- [docs/max-api-2026.md](docs/max-api-2026.md) — изменения MAX Bot API в 2026
  и покрытие их плагином.
- [research/](research/) — устройство DSH-плагинов, MAX Bot API, каталог фич.
- [dsh-max-notify/README.md](dsh-max-notify/README.md) — справка по пакету (EN).

## Лицензия

MIT — см. [LICENSE](LICENSE).
