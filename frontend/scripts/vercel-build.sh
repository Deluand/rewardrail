#!/bin/sh
# Vercel build for the frontend. Runs from frontend/ (the project root
# directory). The blueprint is a build artifact that is not in git, so the
# validators are compiled from source here with the same Aiken version as CI,
# then the off-chain library bundles them and Next.js builds the dApp.
set -eu

AIKEN_VERSION="v1.1.24"
TOOLS="${TMPDIR:-/tmp}/rewardrail-tools"

if ! command -v aiken >/dev/null 2>&1; then
  echo "Installing Aiken ${AIKEN_VERSION} ..."
  mkdir -p "$TOOLS"
  base="https://github.com/aiken-lang/aiken/releases/download/${AIKEN_VERSION}"
  file="aiken-x86_64-unknown-linux-musl.tar.gz"
  curl -sSfL "$base/$file" -o "$TOOLS/$file"
  curl -sSfL "$base/$file.sha256" -o "$TOOLS/$file.sha256"
  (cd "$TOOLS" && sha256sum -c "$file.sha256")
  tar -xzf "$TOOLS/$file" -C "$TOOLS"
  PATH="$(dirname "$(find "$TOOLS" -type f -name aiken | head -n 1)"):$PATH"
  export PATH
fi

echo "Compiling validators ..."
(cd ../on-chain && aiken build)
cp ../on-chain/plutus.json ../blueprint/plutus.json

echo "Building the off-chain library ..."
npm --prefix ../off-chain run build

echo "Building the dApp ..."
npx next build
