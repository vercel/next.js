# Custom Vercel Container Registry (VCR) base image for Next.js Storm runner sandboxes.
#
# Built and cached automatically by Storm (`runner.image: { kind: 'dockerfile', ... }` in
# `storm.config.mts`), or explicitly via:
#   pnpm storm:build-image
#
# Bakes:
# - OS packages: git, build-essential (gcc, g++, make), and Ubuntu Chromium shared libraries
# - Node 20.9.0 (+ Corepack 0.34.7, @napi-rs/cli 3.4.1, and pnpm 12.23.0)
# - Go 1.24.13 (required by Turbopack native-route-go tests)
# - Rustup + exact nightly toolchain and components from `rust-toolchain.toml`
# - sccache 0.20.1 (content-hashed rustc compiler cache) and cargo-nextest 0.9.133
# - Playwright Chromium headless shell (1.61.0)
#
# Compiled repository caches (Cargo `target/`, `sccache`, `node_modules`, and Next.js `dist/` +
# Turbo local cache) live in Storm runner snapshots (published to the shared snapshot index with
# `storm snapshots build --shared`) rather than in this base image.
FROM vcr.vercel.com/vercel/sandbox/node:24
SHELL ["/bin/bash", "-c"]

ARG TARGETARCH

ARG NODE_VERSION=20.9.0
ARG NODE_SHA256_X64=f0919f092fbf74544438907fa083c21e76b2d7a4bc287f0607ada1553ef16f60
ARG NODE_SHA256_ARM64=d2a7dbeeb274bfd16b579d2cafb92f673010df36c83a5b55de3916aad6806a6a
ARG COREPACK_VERSION=0.34.7
ARG NAPI_CLI_VERSION=3.4.1
ARG PNPM_VERSION=12.23.0

ARG GO_VERSION=1.24.13
ARG GO_SHA256_AMD64=1fc94b57134d51669c72173ad5d49fd62afb0f1db9bf3f798fd98ee423f8d730
ARG GO_SHA256_ARM64=74d97be1cc3a474129590c67ebf748a96e72d9f3a2b6fef3ed3275de591d49b3

ARG SCCACHE_VERSION=0.20.1
ARG SCCACHE_SHA256_X64=c9f6c5a3ae84d9da0956b28c357a365827bda33f3383647fc0b67484c74a5ea9
ARG SCCACHE_SHA256_ARM64=505324daad5fcbb1a3cab5d57d26ef42baf4d10b236df7de93a008196f1f2230

ARG NEXTEST_VERSION=0.9.133
ARG NEXTEST_SHA256_X64=c42e03975841e4de3d7b80de39683a57f916532f349c1783f736bd55a9388d90
ARG NEXTEST_SHA256_ARM64=27495080ed27032e3bf019a50d2d72b7d85fe48c6391cf24de80d5157771049f

ARG PLAYWRIGHT_VERSION=1.61.0

# 1. System build tools (for Rust native bindings), git, and Chromium shared libraries on Ubuntu 26.04.
USER root
RUN set -euo pipefail \
    && apt-get update -qq -o Acquire::Retries=3 \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq -o Acquire::Retries=3 --no-install-recommends \
      git \
      build-essential \
      ca-certificates \
      curl \
      libasound2t64 \
      libatk-bridge2.0-0t64 \
      libatk1.0-0t64 \
      libatspi2.0-0t64 \
      libcairo2 \
      libcups2t64 \
      libdbus-1-3 \
      libdrm2 \
      libfontconfig1 \
      libfreetype6 \
      libgbm1 \
      libglib2.0-0t64 \
      libnspr4 \
      libnss3 \
      libpango-1.0-0 \
      libx11-6 \
      libxcb1 \
      libxcomposite1 \
      libxdamage1 \
      libxext6 \
      libxfixes3 \
      libxkbcommon0 \
      libxrandr2 \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /vercel/sandbox \
    && chown ubuntu:ubuntu /vercel/sandbox

# Ensure baked toolchains and cache env vars precede preinstalled image shims in both login
# (`bash -lc`) and non-login shells.
RUN set -euo pipefail \
    && printf '%s\n' \
      'export PATH="/vercel/.local/bin:$PATH"' \
      'export RUSTC_WRAPPER="/vercel/.local/bin/sccache"' \
      'export SCCACHE_DIR="/vercel/.cache/sccache"' \
      'export SCCACHE_CACHE_SIZE="20G"' \
      'export TURBO_CACHE_DIR="/vercel/.cache/turbo"' \
      > /etc/profile.d/zz-nextjs-toolchains.sh \
    && chmod 0644 /etc/profile.d/zz-nextjs-toolchains.sh \
    && for profile in /vercel/.bash_profile /vercel/.profile /vercel/.bashrc; do \
         if [ "$profile" = "/vercel/.bash_profile" ] && [ ! -f "$profile" ]; then continue; fi; \
         touch "$profile"; \
         printf '\n# nextjs:storm-toolchains\n' >> "$profile"; \
         cat /etc/profile.d/zz-nextjs-toolchains.sh >> "$profile"; \
         chown ubuntu:ubuntu "$profile"; \
       done

USER ubuntu
ENV HOME=/vercel
ENV PATH="/vercel/.local/bin:${PATH}"
ENV RUSTC_WRAPPER=/vercel/.local/bin/sccache
ENV SCCACHE_DIR=/vercel/.cache/sccache
ENV SCCACHE_CACHE_SIZE=20G
ENV TURBO_CACHE_DIR=/vercel/.cache/turbo

# 2. Node 20.9.0 (CI's NODE_LTS_VERSION), Corepack 0.34.7, @napi-rs/cli 3.4.1, and pnpm.
RUN set -euo pipefail \
    && case "${TARGETARCH:-$(uname -m)}" in \
         amd64|x86_64) node_arch=x64; node_sha256="${NODE_SHA256_X64}" ;; \
         arm64|aarch64) node_arch=arm64; node_sha256="${NODE_SHA256_ARM64}" ;; \
         *) echo "Unsupported target architecture: ${TARGETARCH:-$(uname -m)}" >&2; exit 1 ;; \
       esac \
    && archive="$(mktemp)" \
    && curl -fsSL -o "$archive" "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.gz" \
    && printf '%s  %s\n' "${node_sha256}" "$archive" | sha256sum --check --status \
    && mkdir -p "$HOME/.local/bin" \
    && tar -xzf "$archive" -C "$HOME/.local" \
    && rm -f "$archive" \
    && node_dir="$HOME/.local/node-v${NODE_VERSION}-linux-${node_arch}" \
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
    && case "${TARGETARCH:-$(uname -m)}" in \
         amd64|x86_64) go_arch=amd64; go_sha256="${GO_SHA256_AMD64}" ;; \
         arm64|aarch64) go_arch=arm64; go_sha256="${GO_SHA256_ARM64}" ;; \
         *) echo "Unsupported target architecture: ${TARGETARCH:-$(uname -m)}" >&2; exit 1 ;; \
       esac \
    && archive="$(mktemp)" \
    && curl -fsSL -o "$archive" "https://go.dev/dl/go${GO_VERSION}.linux-${go_arch}.tar.gz" \
    && printf '%s  %s\n' "${go_sha256}" "$archive" | sha256sum --check --status \
    && tar -xzf "$archive" -C "$HOME/.local" \
    && rm -f "$archive" \
    && ln -sf "$HOME/.local/go/bin/go" "$HOME/.local/go/bin/gofmt" "$HOME/.local/bin/"

# 4. Rustup + exact toolchain channel and components from `rust-toolchain.toml` (staged by Storm).
COPY --chown=ubuntu:ubuntu rust-toolchain.toml /tmp/rust-toolchain.toml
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
    && case "${TARGETARCH:-$(uname -m)}" in \
         amd64|x86_64) \
           rust_musl_target=x86_64-unknown-linux-musl; \
           sccache_sha256="${SCCACHE_SHA256_X64}"; \
           nextest_sha256="${NEXTEST_SHA256_X64}" ;; \
         arm64|aarch64) \
           rust_musl_target=aarch64-unknown-linux-musl; \
           sccache_sha256="${SCCACHE_SHA256_ARM64}"; \
           nextest_sha256="${NEXTEST_SHA256_ARM64}" ;; \
         *) echo "Unsupported target architecture: ${TARGETARCH:-$(uname -m)}" >&2; exit 1 ;; \
       esac \
    && archive="$(mktemp)" \
    && curl -fsSL -o "$archive" "https://github.com/mozilla/sccache/releases/download/v${SCCACHE_VERSION}/sccache-v${SCCACHE_VERSION}-${rust_musl_target}.tar.gz" \
    && printf '%s  %s\n' "${sccache_sha256}" "$archive" | sha256sum --check --status \
    && tar -xzf "$archive" -C "$HOME/.local" \
    && rm -f "$archive" \
    && ln -sf "$HOME/.local/sccache-v${SCCACHE_VERSION}-${rust_musl_target}/sccache" "$HOME/.local/bin/sccache" \
    && nextest_archive="$(mktemp)" \
    && curl -fsSL -o "$nextest_archive" "https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-${NEXTEST_VERSION}/cargo-nextest-${NEXTEST_VERSION}-${rust_musl_target}.tar.gz" \
    && printf '%s  %s\n' "${nextest_sha256}" "$nextest_archive" | sha256sum --check --status \
    && tar -xzf "$nextest_archive" -C "$HOME/.local/bin" cargo-nextest \
    && chmod 0755 "$HOME/.local/bin/cargo-nextest" \
    && rm -f "$nextest_archive" \
    && mkdir -p "$HOME/.cache/sccache" "$HOME/.cache/turbo"

# 6. Playwright Chromium headless shell + shared library verification.
RUN set -euo pipefail \
    && pnpm dlx "playwright@${PLAYWRIGHT_VERSION}" install --only-shell chromium \
    && rm -rf "$HOME/.cache/pnpm/dlx"

WORKDIR /vercel/sandbox

# 7. Verify all baked toolchains and Chromium shared libraries inside a login shell as `ubuntu`.
RUN bash -lc 'set -euo pipefail \
    && uname -m \
    && git --version \
    && test "$(node --version)" = "v'"${NODE_VERSION}"'" \
    && test "$(pnpm --version)" = "'"${PNPM_VERSION}"'" \
    && napi --help | sed -n 1p \
    && go version \
    && rustc --version \
    && cargo --version \
    && sccache --version \
    && cargo nextest --version \
    && test "$RUSTC_WRAPPER" = "/vercel/.local/bin/sccache" \
    && shell="$(find "$HOME/.cache/ms-playwright" -type f \( -name chrome-headless-shell -o -name headless_shell \) | head -n 1)" \
    && test -n "$shell" \
    && "$shell" --version \
    && if ldd "$shell" | grep "not found"; then echo "Chromium lacks the libraries above" >&2; exit 1; fi'
