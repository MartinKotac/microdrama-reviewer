#!/bin/sh
# Runs inside node:22.23.5-alpine3.25, the base of the production image, so ffmpeg is the server's version.
# Repo mounted at /src, videos at /videos.
set -e
apk add --no-cache ffmpeg >/dev/null
ffmpeg -version | head -1
mkdir -p /app
cd /src
tar --exclude=./node_modules --exclude=./.next --exclude=./runs --exclude=./examples --exclude=./.env --exclude=./.env.local -cf - . | tar -xf - -C /app
cd /app
npm ci --no-audit --no-fund >/dev/null 2>&1
npm test 2>&1 | grep -E "^# (pass|fail)|^not ok"
find /videos -name "*.mp4" -not -path "*/to-watch/*" | sort | tr '\n' '\0' | xargs -0 npx tsx scripts/check-media.ts
