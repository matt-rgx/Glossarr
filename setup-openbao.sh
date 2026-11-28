#!/usr/bin/env bash

set -euo pipefail

BAO_ADDR="${BAO_ADDR:-http://127.0.0.1:8200}"
BAO_BIN="${BAO_BIN:-/opt/docker/appdata/openbao/bin/bao}"
ROLE_NAME="glossarr"
POLICY_NAME="glossarr"
KV_PATH="homelab/prod/medias/glossarr"
RUNTIME_DIR="/opt/docker/appdata/medias/glossarr/.bao"

if [[ ! -x "$BAO_BIN" ]]; then
  printf 'Erreur : binaire OpenBao introuvable ou non executable : %s\n' "$BAO_BIN" >&2
  exit 1
fi

if ! BAO_ADDR="$BAO_ADDR" "$BAO_BIN" token lookup >/dev/null 2>&1; then
  printf '%s\n' 'Erreur : aucune session OpenBao authentifiee.' >&2
  printf 'Authentifie-toi d abord avec : BAO_ADDR=%s %s login -method=userpass -path=userpass username=<ton-utilisateur>\n' "$BAO_ADDR" "$BAO_BIN" >&2
  exit 1
fi

if [[ -z "${TVDB_API_KEY:-}" || -z "${TMDB_API_KEY:-}" ]]; then
  printf '%s\n' 'Erreur : TVDB_API_KEY et TMDB_API_KEY doivent etre fournees dans l environnement.' >&2
  exit 1
fi

export BAO_ADDR

policy_file="$(mktemp)"
secret_id_tmp="$RUNTIME_DIR/openbao_secret_id.tmp.$$"
trap 'rm -f "$policy_file" "$secret_id_tmp"' EXIT

cat > "$policy_file" <<EOF
path "homelab/data/prod/medias/glossarr" {
  capabilities = ["read"]
}
EOF

"$BAO_BIN" policy write "$POLICY_NAME" "$policy_file" >/dev/null
"$BAO_BIN" write "auth/approle/role/$ROLE_NAME" \
  token_policies="$POLICY_NAME" \
  token_type=service \
  token_ttl=1h \
  token_max_ttl=24h \
  >/dev/null

install -d -m 700 "$RUNTIME_DIR"
umask 077

role_id="$($BAO_BIN read -field=role_id "auth/approle/role/$ROLE_NAME/role-id")"
printf 'OPENBAO_ROLE_ID=%s\nOPENBAO_ADDR=http://openbao:8200\nOPENBAO_BIN=bao\nOPENBAO_SECRET_ID_FILE=/run/secrets/openbao_secret_id\nOPENBAO_KV_MOUNT=homelab\nOPENBAO_KV_PATH=prod/medias/glossarr\n' \
  "$role_id" > "$RUNTIME_DIR/openbao.env"
chmod 600 "$RUNTIME_DIR/openbao.env"

"$BAO_BIN" write -f -field=secret_id \
  "auth/approle/role/$ROLE_NAME/secret-id" > "$secret_id_tmp"
chmod 600 "$secret_id_tmp"
mv -f "$secret_id_tmp" "$RUNTIME_DIR/openbao_secret_id"

"$BAO_BIN" kv put "$KV_PATH" \
  TVDB_API_KEY="$TVDB_API_KEY" \
  TMDB_API_KEY="$TMDB_API_KEY" \
  >/dev/null

unset TVDB_API_KEY TMDB_API_KEY

printf 'Configuration OpenBao Glossarr terminee.\n'
printf 'Fichiers runtime crees dans : %s\n' "$RUNTIME_DIR"
