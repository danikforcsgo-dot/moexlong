#!/usr/bin/env bash
# Восстановление ключей провайдеров из сейфа после рецикла песочницы.
#
# Использование (пароль выдаёт владелец в чате 2026-12-23, см. docs/ops/key-vault.md):
#   VAULT_PASS='<пароль сейфа>' bash scripts/unseal.sh
#
# Пароль никогда не пишется в файлы и не коммитится в git.
# После распаковки .env руками НЕ создавать — instrumentation-node.ts
# при старте сервера сам поднимет ключи из .secrets/tinkoff.env.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${VAULT_PASS:?нужен пароль сейфа: VAULT_PASS='...' (владелец, чат 2026-12-23)}"
[ -f docs/ops/vault.enc ] || { echo "нет docs/ops/vault.enc — забрать с origin через GitHub MCP get_file_contents"; exit 1; }
mkdir -p .secrets /home/z/.secrets
openssl enc -d -aes-256-cbc -pbkdf2 -a -in docs/ops/vault.enc -out .secrets/tinkoff.env -pass pass:"$VAULT_PASS"
chmod 600 .secrets/tinkoff.env
cp .secrets/tinkoff.env /home/z/.secrets/tinkoff.env
chmod 600 /home/z/.secrets/tinkoff.env
N=$(grep -cE '^(TINKOFF_TOKEN|FINAM_API_KEY)=' .secrets/tinkoff.env || true)
[ "$N" = "2" ] || { echo "ОШИБКА: в распакованном файле $N ключей вместо 2"; exit 1; }
echo "OK: ключи восстановлены (.secrets/tinkoff.env + зеркало /home/z/.secrets/). Health-check и смоук — по инструкции задачи."
