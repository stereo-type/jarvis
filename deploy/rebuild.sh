#!/usr/bin/env bash
# Пересборка и передеплой стека jarvis на хосте.
#
# Запускается кнопкой «Пересобрать» в веб-панели воркера
# (.devin/actions.json → ssh root@host → этот скрипт) или вручную:
#   bash /docker/jarvis.ai.kilop.ru/rebuild.sh        # рабочая копия на хосте
#   bash deploy/rebuild.sh                            # из git-клона деплоя
#
# Рабочая копия лежит ВНЕ git-клона (/docker/jarvis.ai.kilop.ru/rebuild.sh),
# поэтому не конфликтует с git pull. После pull скрипт сам подхватывает
# обновлённую версию из репо (deploy/rebuild.sh) и перезапускается.
set -euo pipefail

APP=/docker/jarvis.ai.kilop.ru/app
ENV_SRC=/docker/devin/projects/jarvis/.env
URL=https://jarvis.ai.kilop.ru
STATUS_API=https://ai.kilop.ru/api/deploy/status
SELF=$(readlink -f "$0")
REPO_SELF=$APP/deploy/rebuild.sh
# egress-оверлей с mihomo-прокси: рабочая копия ВНЕ клона (как этот скрипт)
EGRESS=/docker/jarvis.ai.kilop.ru/compose.egress.yaml
REPO_EGRESS=$APP/deploy/compose.egress.yaml

cd "$APP"

on_err() {
  curl -fsS -m 10 -X POST -H 'Content-Type: application/json' \
    -d '{"project":"jarvis","status":"failed","data":"action rebuild failed"}' \
    "$STATUS_API" 2>/dev/null || true
  echo "rebuild FAILED" >&2
  exit 1
}
trap on_err ERR

# 1. .env: копия из devin-workspace + служебные переменные деплоя.
#    printf '\n...' — исходный .env может не оканчиваться переводом строки:
#    склейка `...=trueCOMPOSE_PROJECT_NAME=...` ломает имя проекта и
#    compose поднимает второй стек `app-*` на занятом порту 8370.
if [ -f "$ENV_SRC" ]; then
  cp "$ENV_SRC" .env
  printf '\nCOMPOSE_PROJECT_NAME=jarvis\nJARVIS_PROXY_NETWORK=traefik_default\nJARVIS_PUBLIC_URL=%s\n' "$URL" >> .env
  chmod 600 .env
fi

# 2. git pull + синк deploy-файлов на хост (канон — репо, рабочие
#    копии лежат ВНЕ клона в /docker/jarvis.ai.kilop.ru/).
if [ "${1:-}" != "--no-pull" ]; then
  git pull --ff-only
  # сперва сам скрипт: при расхождении — обновить и перезапуститься
  # (до синка остальных, чтобы не править $SELF из-под себя).
  if [ -f "$REPO_SELF" ] && ! cmp -s "$REPO_SELF" "$SELF"; then
    cp "$REPO_SELF" "$SELF"
    exec bash "$SELF" --no-pull
  fi
fi
# остальные deploy-файлы — синк при каждом запуске (в т.ч. после
# перезапуска с --no-pull)
for f in compose.egress.yaml check-telegram.sh; do
  src="$APP/deploy/$f"; dst="/docker/jarvis.ai.kilop.ru/$f"
  if [ -f "$src" ] && ! cmp -s "$src" "$dst"; then cp "$src" "$dst"; fi
done
SHA=$(git log -1 --format=%h)

# 3. Пересборка + recreate (env применяется только при recreate).
FILES=(-f compose.yaml -f compose.proxy.yaml)
[ -f "$EGRESS" ] && FILES+=(-f "$EGRESS")
docker compose "${FILES[@]}" up -d --build --force-recreate --wait

# 4. Проверки: контейнеры healthy + healthcheck снаружи.
docker compose -p jarvis ps --format '{{.Name}} {{.Status}}'
curl -fsS -m 10 "$URL/health"
echo

curl -fsS -m 10 -X POST -H 'Content-Type: application/json' \
  -d "{\"project\":\"jarvis\",\"status\":\"success\",\"data\":\"action rebuild: $SHA\"}" \
  "$STATUS_API" 2>/dev/null || true
echo "rebuild OK: $SHA"
