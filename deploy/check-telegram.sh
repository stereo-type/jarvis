#!/usr/bin/env bash
# «Проверка связи»: тестовое сообщение в Telegram ИЗ jarvis-app-1 —
# через ту же цепочку, что и у приложения (undici EnvHttpProxyAgent →
# mihomo). Доказывает, что у app-контейнера есть доступ к Telegram API.
#
# Бот и чат берутся из настроек пользователя воркера
# (kv us:<user>: telegram.bot_token [enc:v1:], telegram.chat_id,
# telegram.thread_id). Чтение — внутри devin-devin-1, там живут
# MYSQL_* env и библиотека cryptography (ключ — kv secret_key).
#
# Переопределения: JARVIS_CHECK_USER (default slava),
# JARVIS_CHECK_CTN (default jarvis-app-1).
set -euo pipefail

W_USER=${JARVIS_CHECK_USER:-slava}
APP_CTN=${JARVIS_CHECK_CTN:-jarvis-app-1}
DEVIN_CTN=${JARVIS_CHECK_DEVIN:-devin-devin-1}

CREDS=$(docker exec -i "$DEVIN_CTN" python3 - "$W_USER" <<'PYEOF'
import json, os, sys, pymysql
from cryptography.fernet import Fernet
user = sys.argv[1]
conn = pymysql.connect(host=os.environ["MYSQL_HOST"],
    port=int(os.environ["MYSQL_PORT"]),
    user=os.environ["MYSQL_USER"],
    password=os.environ["MYSQL_PASSWORD"],
    database=os.environ["MYSQL_DATABASE"])
cur = conn.cursor()
def kv(k):
    cur.execute("SELECT v FROM kv WHERE k=%s", (k,))
    row = cur.fetchone()
    return row[0] if row and row[0] else ""
d = json.loads(kv(f"us:{user}") or "{}")
def dec(v):
    if isinstance(v, str) and v.startswith("enc:v1:"):
        return Fernet(kv("secret_key").encode()).decrypt(v[7:].encode()).decode()
    return v if isinstance(v, str) else ""
print("\x1f".join([dec(d.get("telegram.bot_token", "")),
                   dec(d.get("telegram.chat_id", "")),
                   dec(d.get("telegram.thread_id", ""))]))
PYEOF
) || { echo "не прочитать настройки $W_USER из $DEVIN_CTN"; exit 1; }

TOKEN=$(printf %s "$CREDS" | cut -d $'\x1f' -f1)
CHAT=$(printf %s "$CREDS" | cut -d $'\x1f' -f2)
THREAD=$(printf %s "$CREDS" | cut -d $'\x1f' -f3)
[ -n "$TOKEN" ] && [ -n "$CHAT" ] || { echo "у $W_USER не заданы telegram.bot_token/chat_id"; exit 1; }

docker exec -e TG_TOKEN="$TOKEN" -e TG_CHAT="$CHAT" -e TG_THREAD="$THREAD" \
  "$APP_CTN" node -e '
const {EnvHttpProxyAgent} = require("undici");
const {TG_TOKEN: tok, TG_CHAT: chat, TG_THREAD: thread} = process.env;
const body = {chat_id: chat,
  text: "проверка связи: " + process.env.HOSTNAME +
        " → mihomo → Telegram ✓ " + new Date().toISOString()};
if (thread) body.message_thread_id = Number(thread);
fetch("https://api.telegram.org/bot" + tok + "/sendMessage", {
  method: "POST", headers: {"content-type": "application/json"},
  body: JSON.stringify(body), dispatcher: new EnvHttpProxyAgent()})
  .then(async r => {
    const j = await r.json();
    console.log("sendMessage http", r.status, "ok:", j.ok,
                j.ok ? "msg_id " + j.result.message_id
                     : (j.description || ""));
    process.exit(j.ok ? 0 : 1);
  })
  .catch(e => { console.log("sendMessage FAIL:", e.message); process.exit(1); })
'
