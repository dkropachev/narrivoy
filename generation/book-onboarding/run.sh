#!/bin/sh
set -eu
runtime_dir="$PWD/.runtime/book-onboarding"
mkdir -p "$runtime_dir"
go -C generation/book-onboarding build -o "$runtime_dir/book-onboard" .
exec "$runtime_dir/book-onboard" "$@"
