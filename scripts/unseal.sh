#!/usr/bin/env bash
# Вскрытие сейфа ключей docs/ops/vault.enc -> .secrets/tinkoff.env (+зеркало).
# Использование: VAULT_PASS='пароль' bash scripts/unseal.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${VAULT_PASS:?Нужен VAULT_PASS (у владельца)}"
mkdir -p .secrets /home/z/.secrets
openssl enc -d -aes-256-cbc -pbkdf2 -a -in docs/ops/vault.enc -out .secrets/tinkoff.env -pass env:VAULT_PASS
cp .secrets/tinkoff.env /home/z/.secrets/tinkoff.env
chmod 600 .secrets/tinkoff.env /home/z/.secrets/tinkoff.env
grep -q '^TINKOFF_TOKEN=' .secrets/tinkoff.env && grep -q '^FINAM_API_KEY=' .secrets/tinkoff.env \
  && echo "OK: ключи восстановлены в .secrets/tinkoff.env и зеркало" \
  || { echo "ОШИБКА: не все ключи в сейфе"; exit 1; }
