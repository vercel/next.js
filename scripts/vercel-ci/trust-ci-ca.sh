#!/usr/bin/env bash
set -euo pipefail

# Configure git identity for tests (e.g. create-next-app) that initialize git repos.
git config --global user.name "vercel-ci-bot"
git config --global user.email "infra+ci@vercel.com"

# Import Vercel CI's CA bundle into Chromium's NSS certificate database so HTTPS
# requests from headless Chromium trust the CI proxy CA.
# See https://vercel.com/docs/ci/guides/end-to-end-tests
if [ -n "${SSL_CERT_FILE:-}" ] && [ -f "${SSL_CERT_FILE}" ]; then
  if ! command -v certutil >/dev/null 2>&1; then
    apt-get update -qq
    apt-get install -y -qq libnss3-tools >/dev/null
  fi

  mkdir -p /tmp/ci-ca /root/.pki/nssdb
  rm -f /tmp/ci-ca/*.crt
  awk '/-----BEGIN CERTIFICATE-----/ { n += 1; out = sprintf("/tmp/ci-ca/%03d.crt", n) }
    out { print > out }
    /-----END CERTIFICATE-----/ { close(out); out = "" }' "$SSL_CERT_FILE"

  if [ ! -f /root/.pki/nssdb/cert9.db ]; then
    certutil -N -d sql:/root/.pki/nssdb --empty-password
  fi

  for cert in /tmp/ci-ca/*.crt; do
    [ -f "$cert" ] || continue
    certutil -A -d sql:/root/.pki/nssdb -n "$(basename "$cert")" -t C,, -i "$cert"
  done
fi

exec "$@"
