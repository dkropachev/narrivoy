#!/bin/sh
set -eu
runtime_dir="$PWD/.runtime/book-onboarding"
fallback_model="$PWD/.runtime/asr-model-large-v3"
if [ -z "${BOOK_ONBOARD_ASR_FALLBACK_MODEL:-}" ] && [ -f "$fallback_model/model.bin" ]; then
  export BOOK_ONBOARD_ASR_FALLBACK_MODEL="$fallback_model"
fi
mkdir -p "$runtime_dir"
go -C generation/book-onboarding build -o "$runtime_dir/book-onboard" .
exec "$runtime_dir/book-onboard" "$@"
