ARG PG
FROM postgres:${PG}-bookworm AS build
ARG PG
ARG HYDRADB_REF
RUN apt-get update && apt-get install -y --no-install-recommends build-essential curl \
    ca-certificates pkg-config libclang-dev clang postgresql-server-dev-${PG} \
    && rm -rf /var/lib/apt/lists/*
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.99.0
ENV PATH=/root/.cargo/bin:$PATH
RUN test -n "$HYDRADB_REF" && mkdir /src \
    && curl -sSfL "https://codeload.github.com/hydra-db/hydradb/tar.gz/${HYDRADB_REF}" | tar -xz -C /src --strip-components 1
WORKDIR /src/crates/pg-hydradb
RUN PGRX_PG_CONFIG_PATH=/usr/lib/postgresql/${PG}/bin/pg_config \
    cargo build --release --locked --no-default-features --features pg${PG}

FROM scratch
COPY --from=build /src/crates/pg-hydradb/target/release/libpg_hydradb.so /lib/pg_hydradb.so
COPY --from=build /src/crates/pg-hydradb/pg_hydradb.control /extension/
COPY --from=build /src/crates/pg-hydradb/sql/ /extension/
