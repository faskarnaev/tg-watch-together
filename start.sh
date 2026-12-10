#!/usr/bin/env bash
# Запуск: ./start.sh          — проверки, установка зависимостей, старт
#         ./start.sh --setup  — заново ввести настройки (.env)
set -e
cd "$(dirname "$0")"

# 1. Node.js
if ! command -v node >/dev/null 2>&1; then
  echo "❌ Node.js не найден. Установите версию 20.6 или новее: https://nodejs.org"
  exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>20||(a===20&&b>=6)?0:1)'; then
  echo "❌ Нужен Node.js 20.6+, сейчас: $(node -v)"
  exit 1
fi

# 2. Настройки (.env)
if [ "$1" = "--setup" ] || [ ! -f .env ]; then
  if [ ! -t 0 ]; then
    echo "❌ Нет файла .env. Скопируйте .env.example в .env и заполните."
    exit 1
  fi
  echo "⚙️  Настройка (значения сохранятся в .env)"
  read -r -p "BOT_TOKEN (от @BotFather): " BOT_TOKEN
  read -r -p "BOT_USERNAME (без @): " BOT_USERNAME
  read -r -p "APP_SHORT_NAME (Enter = watch, '-' = главное мини-приложение бота без short name): " APP_SHORT_NAME
  [ "$APP_SHORT_NAME" = "-" ] && APP_SHORT_NAME="" && NO_SHORT=1
  read -r -p "WEBAPP_URL (публичный https-адрес, без / в конце): " WEBAPP_URL
  read -r -p "PORT [3000]: " PORT
  {
    printf 'BOT_TOKEN=%s\n' "$BOT_TOKEN"
    printf 'BOT_USERNAME=%s\n' "${BOT_USERNAME#@}"
    if [ -n "$NO_SHORT" ]; then printf 'APP_SHORT_NAME=\n'; else printf 'APP_SHORT_NAME=%s\n' "${APP_SHORT_NAME:-watch}"; fi
    printf 'WEBAPP_URL=%s\n' "${WEBAPP_URL%/}"
    printf 'PORT=%s\n' "${PORT:-3000}"
    printf 'DEV=0\n'
  } > .env
  chmod 600 .env
  echo "✅ .env сохранён"
fi

for v in BOT_TOKEN BOT_USERNAME WEBAPP_URL; do
  if ! grep -qE "^${v}=.+" .env; then
    echo "❌ В .env не заполнено ${v}. Запустите ./start.sh --setup"
    exit 1
  fi
done

# 3. Зависимости
if [ ! -d node_modules ] || [ package.json -nt node_modules ]; then
  echo "📦 Установка зависимостей…"
  npm install --no-audit --no-fund
fi

# 4. Старт
echo "🚀 Запуск… (остановить: Ctrl+C)"
exec npm start
