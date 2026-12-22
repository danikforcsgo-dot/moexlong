# Сейф ключей провайдеров (vault.enc) — инструкция для агента и владельца

Проблема: откат песочницы теряет untracked-файлы, включая ОБА durable-экземпляра
ключей (`.secrets/tinkoff.env` и зеркало `/home/z/.secrets/tinkoff.env`), а также
незапушенные локальные коммиты. Единственная структура, переживающая рецикл, —
файл, доставленный в origin.

## Что такое сейф

- `docs/ops/vault.enc` — AES-256-CBC (PBKDF2), base64-armored шифроблок пары
  ключей `TINKOFF_TOKEN` + `FINAM_API_KEY` (т.е. содержимое `.secrets/tinkoff.env`).
  Текстовый файл — переносится через GitHub MCP push_files.
- Пароль сейфа выдан владельцем в чате 2026-12-23 и в git никогда не пишется.
  Если пароль потерян — владелец выдаёт его повторно (ключи повторно НЕ нужны).

## Восстановление после рецикла (для агента)

1. Если `docs/ops/vault.enc` отсутствует локально — забрать с origin:
   GitHub MCP `get_file_contents` (owner=danikforcsgo-dot, repo=moexlong,
   path=docs/ops/vault.enc, ref=refs/heads/main), сохранить в проект.
2. Пароль — попросить у владельца в чате (либо взять из истории чата, если она
   доступна в текущей сессии).
3. `VAULT_PASS='<пароль>' bash scripts/unseal.sh` — скрипт сам создаст
   `.secrets/tinkoff.env` (chmod 600) и зеркало, проверит наличие обоих ключей.
4. Health-check (только HTTP-коды): T-Bank POST `...UsersService/GetAccounts`
   (Bearer TINKOFF_TOKEN) и Finam POST `/v1/sessions` ({"secret": FINAM_API_KEY}),
   `curl --cacert certs/russian-trusted-ca.pem --max-time 20`; 200 = жив.
5. `.env` руками НЕ создавать — instrumentation-node.ts поднимет ключи в env
   при старте сервера.

## Пересоздание сейфа (при смене ключей)

1. Обновить `.secrets/tinkoff.env` (chmod 600) и зеркало.
2. `openssl enc -aes-256-cbc -pbkdf2 -salt -a -in .secrets/tinkoff.env -out docs/ops/vault.enc -pass pass:'<новый пароль>'`
3. Раундтрип-проверка (grep -c по ключам = 2, значения не печатать).
4. Закоммитить `docs/ops/vault.enc` локально и доставить в origin через MCP
   push_files В ТОТ ЖЕ ДЕНЬ (незапушенные коммиты рецикл съедает).
5. Пароль сообщить владельцу; старый пароль больше не действует.
