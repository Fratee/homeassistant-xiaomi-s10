#!/usr/bin/env sh
set -e

if [ -d "/homeassistant" ] && [ -f "/app/lovelace/xiaomi-s10-card.js" ]; then
  mkdir -p /homeassistant/www
  cp -f /app/lovelace/xiaomi-s10-card.js /homeassistant/www/xiaomi-s10-card.js
  echo "Installed/updated Lovelace card at /config/www/xiaomi-s10-card.js (/local/xiaomi-s10-card.js)"
fi

echo "Starting Xiaomi Robot Vacuum S10 Local Add-on..."
exec node /app/src/server.js
