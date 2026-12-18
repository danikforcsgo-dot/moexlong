# 4C Engine · MOEX торговый терминал

Веб-терминал для акций Московской биржи (режим TQBR): уровни поддержки/сопротивления по
профилю объёма, свипы, климаксы объёма, магнитные цели, сканер watchlist и ML-снимки.
Веб-порт стратегии Pine Script v6.3.3 («4C Engine»).

Данные: Finam Trade API (первичный провайдер) → Т-Банк Invest API (резерв) → SQLite-кэш.
Только реальные рыночные данные: синтетические серии движком не считаются.
MOEX ISS удалён из проекта (директива 2026-12-13).

## Стек

- Next.js 16 (App Router) + TypeScript 5, единственный маршрут `/`
- Tailwind CSS 4 + shadcn/ui (New York), Lucide-иконки
- Prisma ORM + SQLite (файл `db/custom.db`)
- Bun как пакетный менеджер и рантайм разработки

## Быстрый старт

```bash
# 1. зависимости (нужен bun: https://bun.sh)
bun install

# 2. окружение
cp env.example .env
#   — укажите DATABASE_URL (абсолютный путь надёжнее) и ключи провайдеров:
#     FINAM_API_KEY (первичный) и/или TINKOFF_TOKEN (резерв)

# 3. схема БД
bun run db:push

# 4. разработка (http://localhost:3000, логи — в dev.log)
bun run dev
```

Продакшен-сборка (кроссплатформенно, Windows включительно):

```bash
bun run build   # next build + копирование static/public в standalone (с чисткой .env/.secrets/БД из артефакта)
bun run start   # node scripts/start-prod.mjs (NODE_ENV=production; APP_DB_FILE=<проект>/db/custom.db)
```

Пакетный менеджер — только bun; lock-файл в репозитории один (`bun.lock`).
`npm install` не поддерживается (создаёт несогласованный `package-lock.json`).

## Переменные окружения

Полный список с комментариями — в `.env.example`. Ключевые:

| Переменная | Назначение |
| --- | --- |
| `DATABASE_URL` | SQLite БД. CLI резолвит относительный путь от `prisma/schema.prisma`, рантайм — от корня проекта (нормализация в `src/lib/server/db-url.ts`, `connection_limit=1` ставится автоматически) |
| `APP_DB_FILE` | Явное переопределение файла БД для рантайма |
| `FINAM_API_KEY` | Ключ Finam Trade API (первичный провайдер) |
| `TINKOFF_TOKEN` | Токен T-Bank Invest API (резерв) |
| `TINKOFF_SECRETS_FILE` | Файл секретов (по умолчанию `<проект>/.secrets/tinkoff.env`) |
| `SETTINGS_BACKUP_FILE` | Durable-бэкап настроек (по умолчанию `<проект>/.secrets/app-settings.json`) |
| `APP_API_TOKEN` / `NEXT_PUBLIC_API_TOKEN` | Опциональная защита мутаций API (см. ниже) |

## Защита API

По умолчанию терминал — локальный инструмент без аутентификации. Слои защиты:

1. `Sec-Fetch-Site: cross-site` отклоняется (CSRF из чужих сайтов) — `src/lib/server/api-guard.ts`;
2. rate-limit на все API (скользящее окно, per-IP+группа: scan 6/мин, анализ 60/мин, чтение 240/мин);
3. **опциональный токен**: задайте `APP_API_TOKEN` и тот же `NEXT_PUBLIC_API_TOKEN` —
   все мутирующие роуты (`PUT /api/settings`, `POST/DELETE /api/watchlist`,
   `POST /api/scan`, `POST /api/analysis`, `POST /api/ml`) начнут требовать заголовок
   `x-api-token`. Не открывайте порт 3000/81 наружу без токена.

## Архитектура

```
src/
  app/
    page.tsx                  # весь терминал (единственный маршрут)
    api/                      # analysis, scan, quotes, candles, events, signals,
                              # symbols, watchlist, settings, ml, index
    proxy.ts                  # Cache-Control: no-store (конвенция Next 16.5)
  lib/
    engine.ts                 # порт Pine v6.3.3: уровни, профиль, события, MEGA_UP
    engine-memo.ts            # мемоизация тяжёлых прогонов движка
    data.ts                   # SWR + single-flight провайдеров, splitConfirmedBars
    signal-monitor.ts         # фоновый сканер вселенной → /api/signals
    refresher.ts              # 20с поддержание кэша котировок/свечей
    ml/                       # brain, split-модели, волны, win-prob стратегия
    server/
      db-url.ts               # нормализация SQLite URL (P1008-фикс)
      settings.ts             # сохранение настроек + durable-бэкап
      api-guard.ts            # CSRF-гвард + токен + rate-limit
  components/
    chart/                    # canvas-график
    engine/                   # вкладки терминала
    ui/                       # только используемые shadcn-компоненты
prisma/
  schema.prisma               # схема; накатывается через db push
  migrations/0_init/          # справочный снимок схемы (migrate diff)
db/custom.db                  # SQLite-кэш (в git не входит)
```

## Схема БД

Управляется `prisma db push` (без каталога миграций). `prisma/migrations/0_init/migration.sql`
— справочный снимок схемы для ревью/восстановления:

```bash
bunx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script
```

## Замечания по разработке

- Движок считает только ПОДТВЕРЖДЁННЫЕ свечи (`barstate.isconfirmed`-паритет):
  дневной бар закрывается после полуночи МСК, поэтому mega spike появляется
  с задержкой закрытия свечи + ≤30с поллинга.
- Параметры `scoreMin=36`, `profLb=250`, `pRs=72` — пользовательские, не менять.
- Тяжёлые прогоны движка мемоизированы (`src/lib/engine-memo.ts`) — повторные
  поллинг/скан/анализ переиспользуют результат по отпечатку баров+параметров.
