# Сейф ключей провайдеров котировок

Ключи (TINKOFF_TOKEN, FINAM_API_KEY) хранятся зашифрованными в `docs/ops/vault.enc`
(AES-256-CBC + PBKDF2, base64) — единственное durable-хранилище, переживает рециклы песочницы.

## Вскрытие (после рецикла песочницы)

```bash
VAULT_PASS='<пароль сейфа>' bash scripts/unseal.sh
```

Пароль сейфа знает только владелец. Ключи при старте сервера автоматически поднимаются
в env через `src/instrumentation-node.ts` — руками `.env` не создавать.

## Пересоздание (после смены ключей)

```bash
openssl enc -aes-256-cbc -pbkdf2 -salt -a -in .secrets/tinkoff.env -out docs/ops/vault.enc -pass env:VAULT_PASS
```

Затем коммит `docs/ops/vault.enc` и доставка в origin (GitHub MCP push_files, файл ~240 байт).
Сырые значения ключей никогда не печатаются и не коммитятся (`.secrets/` в .gitignore).
