# The Solana tools are x86-64 builds, so this image is too, also on a Mac with
# an Apple chip (emulated there). Node, pnpm and Rust come from the features
# in devcontainer.json.
FROM --platform=linux/amd64 mcr.microsoft.com/devcontainers/base:3-noble

# bzip2: the Solana archives. libudev1: the solana command. libssl-dev and
# pkg-config: a crate the program tests use. python3: scripts/verify-program.sh.
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential bzip2 libssl-dev libudev1 pkg-config python3 \
  && rm -rf /var/lib/apt/lists/*

# The same archives, versions and SHA-256 digests as CI: the script holds them.
# Installed as the container's user, because cargo-build-sbf writes beside them.
COPY --chmod=0755 scripts/install-solana-tools.sh /tmp/install-solana-tools.sh
USER vscode
RUN bash /tmp/install-solana-tools.sh /home/vscode/.local/share/ghostlink-tools
USER root
