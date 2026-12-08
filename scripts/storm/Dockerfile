# Custom Vercel Container Registry (VCR) base image for Next.js Storm runner sandboxes.
#
# Built and cached automatically by Storm (`runner.image: { kind: 'dockerfile', ... }` in
# `storm.config.mts`), or explicitly via:
#   pnpm storm:build-image
#
# Bakes:
# - OS packages: git, gcc, gcc-c++, make, and Amazon Linux 2023 Chromium shared libraries
# - Node 20.9.0 (+ Corepack 0.34.7, @napi-rs/cli 3.4.1, and pnpm 12.23.0)
# - Go 1.24.13 (required by Turbopack native-route-go tests)
# - Rustup + exact nightly toolchain and components from `rust-toolchain.toml`
# - sccache 0.20.1 (content-hashed rustc compiler cache) and cargo-nextest 0.9.133
# - Playwright Chromium headless shell (1.61.0)
#
# Compiled repository caches (Cargo `target/`, `sccache`, `node_modules`, and Next.js `dist/` +
# Turbo local cache) live in Storm runner snapshots (published to the shared snapshot index with
# `storm snapshots build --publish`) rather than in this base image.
FROM vcr.vercel.com/vercel/sandbox/node:al-24
SHELL ["/bin/bash", "-c"]

ARG NODE_VERSION=20.9.0
ARG NODE_SHA256_X64=f0919f092fbf74544438907fa083c21e76b2d7a4bc287f0607ada1553ef16f60
ARG COREPACK_VERSION=0.34.7
ARG NAPI_CLI_VERSION=3.4.1
ARG PNPM_VERSION=12.23.0

ARG GO_VERSION=1.24.13
ARG GO_SHA256_AMD64=1fc94b57134d51669c72173ad5d49fd62afb0f1db9bf3f798fd98ee423f8d730

ARG SCCACHE_VERSION=0.20.1
ARG SCCACHE_SHA256_X64=c9f6c5a3ae84d9da0956b28c357a365827bda33f3383647fc0b67484c74a5ea9

ARG NEXTEST_VERSION=0.9.133
ARG NEXTEST_SHA256_X64=c42e03975841e4de3d7b80de39683a57f916532f349c1783f736bd55a9388d90

ARG PLAYWRIGHT_VERSION=1.61.0

# 1. System build tools (for Rust native bindings), git, and Chromium shared libraries on AL2023.
USER root
RUN set -euo pipefail \
    && dnf install -y -q \
      git \
      gcc \
      gcc-c++ \
      make \
      alsa-lib \
      atk \
      at-spi2-atk \
      at-spi2-core \
      cairo \
      cups-libs \
      dbus-libs \
      libdrm \
      libX11 \
      libxcb \
      libXcomposite \
      libXdamage \
      libXext \
      libXfixes \
      libXrandr \
      libxkbcommon \
      mesa-libgbm \
      nspr \
      nss \
      pango \
    && dnf clean all \
    && rm -rf /var/cache/dnf

# Ensure baked toolchains and cache env vars precede preinstalled image shims in both login
# (`bash -lc`) and non-login shells.
RUN set -euo pipefail \
    && printf '%s\n' \
      'export PATH="/home/vercel-sandbox/.local/bin:$PATH"' \
      'export RUSTC_WRAPPER="/home/vercel-sandbox/.local/bin/sccache"' \
      'export SCCACHE_DIR="/home/vercel-sandbox/.cache/sccache"' \
      'export SCCACHE_CACHE_SIZE="20G"' \
      'export TURBO_CACHE_DIR="/home/vercel-sandbox/.cache/turbo"' \
      > /etc/profile.d/zz-nextjs-toolchains.sh \
    && chmod 0644 /etc/profile.d/zz-nextjs-toolchains.sh \
    && for profile in /home/vercel-sandbox/.bash_profile /home/vercel-sandbox/.bashrc; do \
         touch "$profile"; \
         printf '\n# nextjs:storm-toolchains\n' >> "$profile"; \
         cat /etc/profile.d/zz-nextjs-toolchains.sh >> "$profile"; \
         chown vercel-sandbox:vercel-sandbox "$profile"; \
       done

USER vercel-sandbox
ENV HOME=/home/vercel-sandbox
ENV PATH="/home/vercel-sandbox/.local/bin:${PATH}"
ENV RUSTC_WRAPPER=/home/vercel-sandbox/.local/bin/sccache
ENV SCCACHE_DIR=/home/vercel-sandbox/.cache/sccache
ENV SCCACHE_CACHE_SIZE=20G
ENV TURBO_CACHE_DIR=/home/vercel-sandbox/.cache/turbo

# 2. Node 20.9.0 (CI's NODE_LTS_VERSION), Corepack 0.34.7, @napi-rs/cli 3.4.1, and pnpm.
RUN set -euo pipefail \
    && archive="$(mktemp)" \
    && curl -fsSL -o "$archive" "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz" \
    && printf '%s  %s\n' "${NODE_SHA256_X64}" "$archive" | sha256sum --check --status \
    && mkdir -p "$HOME/.local/bin" \
    && tar -xzf "$archive" -C "$HOME/.local" \
    && rm -f "$archive" \
    && node_dir="$HOME/.local/node-v${NODE_VERSION}-linux-x64" \
    && export PATH="$node_dir/bin:$HOME/.local/bin:$PATH" \
    && npm install -g --prefix "$node_dir" --no-fund --no-audit \
         "corepack@${COREPACK_VERSION}" \
         "@napi-rs/cli@${NAPI_CLI_VERSION}" \
    && npm cache clean --force \
    && for program in node npm npx corepack napi; do \
         ln -sf "$node_dir/bin/$program" "$HOME/.local/bin/$program"; \
       done \
    && corepack enable --install-directory "$HOME/.local/bin" pnpm \
    && corepack install -g "pnpm@${PNPM_VERSION}"

# 3. Go (required by Turbopack native-route-go tests).
RUN set -euo pipefail \
    && archive="$(mktemp)" \
    && curl -fsSL -o "$archive" "https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz" \
    && printf '%s  %s\n' "${GO_SHA256_AMD64}" "$archive" | sha256sum --check --status \
    && tar -xzf "$archive" -C "$HOME/.local" \
    && rm -f "$archive" \
    && ln -sf "$HOME/.local/go/bin/go" "$HOME/.local/go/bin/gofmt" "$HOME/.local/bin/"

# 4. Rustup + exact toolchain channel and components from `rust-toolchain.toml` (staged by Storm).
COPY --chown=vercel-sandbox:vercel-sandbox rust-toolchain.toml /tmp/rust-toolchain.toml
RUN set -euo pipefail \
    && read -r rust_channel rust_components <<< "$(node -e 'const fs = require("node:fs"); const toml = fs.readFileSync("/tmp/rust-toolchain.toml", "utf8"); const channel = /^channel\s*=\s*"([A-Za-z0-9.-]+)"/m.exec(toml)?.[1]; if (!channel) { console.error("rust-toolchain.toml has no channel"); process.exit(1); } const raw = /^components\s*=\s*\[([^\]]*)\]/m.exec(toml)?.[1] ?? ""; const components = [...raw.matchAll(/"([a-z0-9-]+)"/g)].map(([, c]) => c).join(","); process.stdout.write(channel + " " + components + "\n");')" \
    && rm -f /tmp/rust-toolchain.toml \
    && curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs \
       | sh -s -- -y --no-modify-path --profile minimal --default-toolchain none \
    && ln -sf "$HOME/.cargo/bin/"* "$HOME/.local/bin/" \
    && if [ -n "$rust_components" ]; then \
         rustup toolchain install "$rust_channel" --profile minimal --component "$rust_components"; \
       else \
         rustup toolchain install "$rust_channel" --profile minimal; \
       fi \
    && rustup default "$rust_channel"

# 5. sccache (content-hashed rustc compiler cache) and cargo-nextest (for Rust/Turbopack tests).
RUN set -euo pipefail \
    && archive="$(mktemp)" \
    && curl -fsSL -o "$archive" "https://github.com/mozilla/sccache/releases/download/v${SCCACHE_VERSION}/sccache-v${SCCACHE_VERSION}-x86_64-unknown-linux-musl.tar.gz" \
    && printf '%s  %s\n' "${SCCACHE_SHA256_X64}" "$archive" | sha256sum --check --status \
    && tar -xzf "$archive" -C "$HOME/.local" \
    && rm -f "$archive" \
    && ln -sf "$HOME/.local/sccache-v${SCCACHE_VERSION}-x86_64-unknown-linux-musl/sccache" "$HOME/.local/bin/sccache" \
    && nextest_archive="$(mktemp)" \
    && curl -fsSL -o "$nextest_archive" "https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-${NEXTEST_VERSION}/cargo-nextest-${NEXTEST_VERSION}-x86_64-unknown-linux-musl.tar.gz" \
    && printf '%s  %s\n' "${NEXTEST_SHA256_X64}" "$nextest_archive" | sha256sum --check --status \
    && tar -xzf "$nextest_archive" -C "$HOME/.local/bin" cargo-nextest \
    && chmod 0755 "$HOME/.local/bin/cargo-nextest" \
    && rm -f "$nextest_archive" \
    && mkdir -p "$HOME/.cache/sccache" "$HOME/.cache/turbo"

# 6. Playwright Chromium headless shell + shared library verification.
RUN set -euo pipefail \
    && pnpm dlx "playwright@${PLAYWRIGHT_VERSION}" install --only-shell chromium \
    && rm -rf "$HOME/.cache/pnpm/dlx"

WORKDIR /vercel/sandbox

# 7. Verify all baked toolchains and Chromium shared libraries inside a login shell as `vercel-sandbox`.
RUN bash -lc 'set -euo pipefail \
    && git --version \
    && test "$(node --version)" = "v'"${NODE_VERSION}"'" \
    && test "$(pnpm --version)" = "'"${PNPM_VERSION}"'" \
    && napi --help | sed -n 1p \
    && go version \
    && rustc --version \
    && cargo --version \
    && sccache --version \
    && cargo nextest --version \
    && test "$RUSTC_WRAPPER" = "/home/vercel-sandbox/.local/bin/sccache" \
    && shell="$(find "$HOME/.cache/ms-playwright" -type f -name chrome-headless-shell | head -n 1)" \
    && test -n "$shell" \
    && "$shell" --version \
    && if ldd "$shell" | grep "not found"; then echo "Chromium lacks the libraries above" >&2; exit 1; fi'
