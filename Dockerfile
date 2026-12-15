FROM docker.io/library/rust:1.94.1-slim-bookworm@sha256:cf9dd0ec73e75f827fe59123fff9dc65af1a1c8363c3c31ee8d7f8ad0b6a5fb2 AS build
WORKDIR /app
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY server/schema.sql server/schema.sql
COPY generation/admin/ generation/admin/
COPY generation/onboarding/ generation/onboarding/
COPY server/src/ server/src/
RUN cargo build --locked --release \
    && mv target/release/narrivoy-api /app/narrivoy-api \
    && rm -rf target "${CARGO_HOME:?}/registry"

FROM docker.io/library/debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV HOST=0.0.0.0 PORT=8080
WORKDIR /app
COPY --from=build /app/narrivoy-api /usr/local/bin/narrivoy-api
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/narrivoy-api"]
CMD ["serve"]
