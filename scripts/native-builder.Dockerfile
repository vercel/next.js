# Multi-stage Dockerfile for building Next.js native binaries (next-swc).
#
# Produces a single image that can cross-compile ALL 4 Linux targets
# (x86_64/aarch64 × gnu/musl) from either an x86_64 or aarch64 host.
#
# Build:
#   docker build -t next-swc-builder:latest -f scripts/native-builder.Dockerfile .
#
# The image includes:
#   - Ubuntu 20.04 (glibc 2.31 — broad compatibility baseline)
#   - Clang/LLD for all compilation and linking via --target
#   - GNU cross-sysroots via crossbuild-essential (Ubuntu multiarch)
#   - musl sysroots from GHCR-hosted rust-musl-cross images
#   - Node.js 20 (glibc-linked, used as build tool for all targets)
#   - Rust nightly toolchain (pinned to match rust-toolchain.toml)
#   - @napi-rs/cli for building native Node.js addons

FROM ghcr.io/rust-cross/rust-musl-cross:x86_64-musl@sha256:bcf6a66615f9d5bae659e38ab4311260e0488d1c34ad0ab9f9147f4cd5ef64ed AS musl_x86_64
FROM ghcr.io/rust-cross/rust-musl-cross:aarch64-musl@sha256:eab6a58ff66eaa33fa87fc31ed11403596719ca3f23aa51626fb993d77c1200b AS musl_aarch64

FROM ubuntu:20.04 AS builder

# Avoid interactive prompts during apt-get
ENV DEBIAN_FRONTEND=noninteractive

# Enable multiarch for cross-compilation sysroots.
# Write sources.list from scratch with explicit [arch=...] tags.
# On arm64 hosts: native packages from ports, foreign amd64 from archive.
# On amd64 hosts: native packages from archive, foreign arm64 from ports.
RUN HOST_ARCH=$(dpkg --print-architecture) && \
    if [ "$HOST_ARCH" = "arm64" ]; then \
      NATIVE_MIRROR="http://ports.ubuntu.com/ubuntu-ports"; FOREIGN_ARCH=amd64; \
      FOREIGN_MIRROR="http://archive.ubuntu.com/ubuntu"; \
    else \
      NATIVE_MIRROR="http://archive.ubuntu.com/ubuntu"; FOREIGN_ARCH=arm64; \
      FOREIGN_MIRROR="http://ports.ubuntu.com/ubuntu-ports"; \
    fi && \
    dpkg --add-architecture "$FOREIGN_ARCH" && \
    printf '%s\n' \
      "deb [arch=${HOST_ARCH}] ${NATIVE_MIRROR} focal main universe" \
      "deb [arch=${HOST_ARCH}] ${NATIVE_MIRROR} focal-updates main universe" \
      "deb [arch=${HOST_ARCH}] ${NATIVE_MIRROR} focal-security main universe" \
      "deb [arch=${FOREIGN_ARCH}] ${FOREIGN_MIRROR} focal main universe" \
      "deb [arch=${FOREIGN_ARCH}] ${FOREIGN_MIRROR} focal-updates main universe" \
      "deb [arch=${FOREIGN_ARCH}] ${FOREIGN_MIRROR} focal-security main universe" \
      > /etc/apt/sources.list
  
# Core build tools + GNU cross-compilation sysroots.
# crossbuild-essential installs headers + libs in the multiarch layout
# that clang finds via --target. Both archs installed so the image
# works on either host architecture.
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl ca-certificates \
    clang lld llvm pkg-config wget git xz-utils libssl-dev libtinfo5 libtinfo6 \
    crossbuild-essential-amd64 crossbuild-essential-arm64 \
    && rm -rf /var/lib/apt/lists/*

# Primary release targets compile C/C++ dependencies with pinned upstream LLVM.
# Extract only the compiler, archive tools, and resource headers (~237 MB), not
# the full 7.5 GB SDK. Target libc and headers still come from the GNU sysroots.
# Excluded targets skip the large download and keep using the distro toolchain.
ARG INSTALL_NATIVE_LLVM=1
COPY scripts/install-native-llvm.sh scripts/native-llvm-version.txt /tmp/
ENV NATIVE_LLVM_BIN=/opt/native-llvm/bin
RUN if [ "$INSTALL_NATIVE_LLVM" = "1" ]; then \
      /tmp/install-native-llvm.sh "${NATIVE_LLVM_BIN%/bin}"; \
    fi && \
    rm /tmp/install-native-llvm.sh /tmp/native-llvm-version.txt

# Node.js 20 (glibc-linked, used as a build tool for all targets).
# Installed from the official nodejs.org static tarball rather than via
# NodeSource: the tarball bundles npm and corepack and does not depend on
# NodeSource's apt repo or GPG key server, which has intermittently returned
# HTTP 403 from CI runners. When the key import failed, the NodeSource setup
# script exited 0, so `apt-get install nodejs` silently fell back to Ubuntu's
# stock nodejs package (which does not bundle npm), breaking later npm steps.
ARG NODE_VERSION=20.20.2
RUN case "$(dpkg --print-architecture)" in \
      amd64) NODE_ARCH=x64 ;; \
      arm64) NODE_ARCH=arm64 ;; \
      *) echo "unsupported host architecture: $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac && \
    curl -fsSLo /tmp/node.tar.xz \
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" && \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
      --exclude CHANGELOG.md --exclude LICENSE --exclude README.md && \
    rm /tmp/node.tar.xz && \
    node --version && npm --version

# Import prebuilt musl sysroots from the rust-musl-cross images and stage them
# under /opt/*-cross for docker-native-build.sh. The symlinks provide the
# target names that our clang --sysroot flags use, and libgcc/crt objects are
# copied into the sysroot lib dir so clang/rust-lld can find them while linking.
COPY --from=musl_x86_64 /usr/local/musl /opt/x86_64-linux-musl-cross
COPY --from=musl_aarch64 /usr/local/musl /opt/aarch64-linux-musl-cross
RUN ln -s x86_64-unknown-linux-musl /opt/x86_64-linux-musl-cross/x86_64-linux-musl && \
    ln -s aarch64-unknown-linux-musl /opt/aarch64-linux-musl-cross/aarch64-linux-musl && \
    cp /opt/x86_64-linux-musl-cross/lib/gcc/x86_64-unknown-linux-musl/*/crt*.o \
       /opt/x86_64-linux-musl-cross/lib/gcc/x86_64-unknown-linux-musl/*/libgcc.a \
       /opt/x86_64-linux-musl-cross/x86_64-linux-musl/lib/ && \
    cp /opt/aarch64-linux-musl-cross/lib/gcc/aarch64-unknown-linux-musl/*/crt*.o \
       /opt/aarch64-linux-musl-cross/lib/gcc/aarch64-unknown-linux-musl/*/libgcc.a \
       /opt/aarch64-linux-musl-cross/aarch64-linux-musl/lib/

# Install Rust — pinned nightly from rust-toolchain.toml
# The COPY of rust-toolchain.toml ensures the image rebuilds when the toolchain changes.
COPY rust-toolchain.toml /tmp/rust-toolchain.toml
RUN TOOLCHAIN=$(grep 'channel' /tmp/rust-toolchain.toml | sed 's/.*"\(.*\)".*/\1/') && \
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | \
      sh -s -- -y --default-toolchain "$TOOLCHAIN" --profile minimal && \
    rm /tmp/rust-toolchain.toml

ENV PATH="/root/.cargo/bin:${PATH}"

# Add all 4 Linux rustup targets
RUN rustup target add \
    x86_64-unknown-linux-gnu \
    aarch64-unknown-linux-gnu \
    x86_64-unknown-linux-musl \
    aarch64-unknown-linux-musl

# Install cargo-binstall (for cargo-rustflags) and pinned vercel/sccache fork binary.
# Downloading vercel/sccache directly from GitHub Releases avoids cargo-binstall's
# unretried git shallow clone and its glibc->QuickInstall fallback to upstream
# mozilla/sccache (which lacks the vercel_artifacts backend).
ARG CARGO_BINSTALL_VERSION=1.18.1
ARG SCCACHE_VERSION=v1.0.20260416
ARG SCCACHE_SHA256_X64=dca4987ad84a0fd8460cc4afccbfe9fa253efaf208d1b6628dea951f130515a0
ARG SCCACHE_SHA256_ARM64=93ffe6f25352e19088d333b311969ed18abdc4c2ce77d29dd694fb9ebc7a3d01
RUN set -eu; \
    ARCH=$(uname -m); \
    case "$ARCH" in \
      x86_64) SCCACHE_SHA256="${SCCACHE_SHA256_X64}" ;; \
      aarch64) SCCACHE_SHA256="${SCCACHE_SHA256_ARM64}" ;; \
      *) echo "unsupported host architecture: $ARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 5 --retry-delay 2 --retry-connrefused \
      "https://github.com/cargo-bins/cargo-binstall/releases/download/v${CARGO_BINSTALL_VERSION}/cargo-binstall-${ARCH}-unknown-linux-musl.tgz" \
      | tar xz -C /root/.cargo/bin; \
    npm i -g @napi-rs/cli@3.7.2; \
    cargo binstall --no-confirm --targets "${ARCH}-unknown-linux-musl" cargo-rustflags@0.4.0; \
    curl -fsSL --retry 5 --retry-delay 2 --retry-connrefused -o /tmp/sccache.tar.gz \
      "https://github.com/vercel/sccache/releases/download/${SCCACHE_VERSION}/sccache-${ARCH}-unknown-linux-musl.tar.gz"; \
    echo "${SCCACHE_SHA256}  /tmp/sccache.tar.gz" | sha256sum --check --status; \
    tar -xzf /tmp/sccache.tar.gz -C /root/.cargo/bin sccache; \
    chmod +x /root/.cargo/bin/sccache; \
    rm -f /tmp/sccache.tar.gz; \
    node --version && rustc --version && napi -h > /dev/null && cargo rustflags --help > /dev/null && sccache --version

WORKDIR /build
