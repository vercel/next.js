#!/usr/bin/env bash
set -euo pipefail

git config --global user.name "vercel-ci-bot"
git config --global user.email "infra+ci@vercel.com"

# Import Vercel CI's CA bundle into:
# 1. Chromium's NSS certificate database (/root/.pki/nssdb)
# 2. The system CA trust store (for WebKit/GnuTLS and other system TLS clients)
# 3. Firefox enterprise policies (so Playwright's temporary Firefox profiles trust it)
# See https://vercel.com/docs/ci/guides/end-to-end-tests
if [ -n "${SSL_CERT_FILE:-}" ] && [ -f "${SSL_CERT_FILE}" ]; then
  SUDO=""
  if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  fi
  NSSDB_DIR="${HOME:-/root}/.pki/nssdb"

  if ! command -v certutil >/dev/null 2>&1; then
    $SUDO apt-get update -qq
    DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y -qq --no-install-recommends libnss3-tools >/dev/null
  fi

  mkdir -p /tmp/ci-ca "$NSSDB_DIR"
  rm -f /tmp/ci-ca/*.crt
  awk '/-----BEGIN CERTIFICATE-----/ { n += 1; out = sprintf("/tmp/ci-ca/%03d.crt", n) }
    out { print > out }
    /-----END CERTIFICATE-----/ { close(out); out = "" }' "$SSL_CERT_FILE"

  if [ ! -f "$NSSDB_DIR/cert9.db" ]; then
    certutil -N -d "sql:$NSSDB_DIR" --empty-password
  fi

  for cert in /tmp/ci-ca/*.crt; do
    [ -f "$cert" ] || continue
    certutil -A -d "sql:$NSSDB_DIR" -n "$(basename "$cert")" -t C,, -i "$cert"
    if [ -d /usr/local/share/ca-certificates ]; then
      $SUDO cp "$cert" "/usr/local/share/ca-certificates/vercel-ci-$(basename "$cert")"
    fi
  done

  if command -v update-ca-certificates >/dev/null 2>&1; then
    $SUDO update-ca-certificates >/dev/null 2>&1 || true
  fi

  NODE_BIN="$(command -v node || true)"
  if [ -n "$NODE_BIN" ] && { [ -d /ms-playwright ] || [ "$(id -u)" -eq 0 ] || [ -n "$SUDO" ]; }; then
    $SUDO mkdir -p /etc/firefox/policies
    $SUDO "$NODE_BIN" -e '
      const fs = require("fs");
      const certs = fs.readdirSync("/tmp/ci-ca")
        .filter((f) => f.endsWith(".crt"))
        .sort()
        .map((f) => `/tmp/ci-ca/${f}`);
      const policy = JSON.stringify(
        { policies: { Certificates: { ImportEnterpriseRoots: true, Install: certs } } },
        null,
        2
      );
      fs.writeFileSync("/etc/firefox/policies/policies.json", policy + "\n");
      if (fs.existsSync("/ms-playwright")) {
        for (const entry of fs.readdirSync("/ms-playwright")) {
          if (!entry.startsWith("firefox")) continue;
          const ffDir = `/ms-playwright/${entry}/firefox`;
          if (fs.existsSync(ffDir)) {
            fs.mkdirSync(`${ffDir}/distribution`, { recursive: true });
            fs.writeFileSync(`${ffDir}/distribution/policies.json`, policy + "\n");
          }
        }
      }
    '
  fi
fi

# Ensure Node.js (e.g. pinned Node 20.9.0) trusts Vercel CI's egress proxy CA
# for outbound HTTPS requests (Node uses its bundled CA store unless
# NODE_EXTRA_CA_CERTS is set).
if [ -z "${NODE_EXTRA_CA_CERTS:-}" ]; then
  if [ -n "${SSL_CERT_FILE:-}" ] && [ -f "${SSL_CERT_FILE}" ]; then
    export NODE_EXTRA_CA_CERTS="$SSL_CERT_FILE"
  elif [ -f /etc/ssl/certs/ca-certificates.crt ]; then
    export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
  fi
fi

exec "$@"
