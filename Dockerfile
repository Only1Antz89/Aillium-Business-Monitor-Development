# ABMD services image. One image, role chosen by the first argument
# (api | ingestion | mcp | orchestrator). Runs as a non-root user.
#
# `--target amie` builds the AMIE job image: the same app plus Python 3.12
# and the pinned, reviewed Last30Days engine (MIT). Last30Days runs with its
# Python engine only (no binary download), no reasoning provider and no
# credentials. Build: docker build --target amie -t <repo>:<tag>-amie .
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY contracts ./contracts
COPY services ./services
COPY intelligence ./intelligence
COPY fixtures ./fixtures
RUN npm run build && npm prune --omit=dev

FROM python:3.12-slim-bookworm AS python

# Pinned Last30Days source: the commit reviewed on 8 Dec 2026 (commit-addressed archive).
FROM python AS last30days
ARG LAST30DAYS_COMMIT=7b4eb89f74979945734c6c8601ef25f78e5ce476
RUN python3 -c "import urllib.request,sys; urllib.request.urlretrieve('https://codeload.github.com/mvanhorn/last30days-skill/tar.gz/' + sys.argv[1], '/tmp/l30.tgz')" "$LAST30DAYS_COMMIT" \
 && mkdir -p /src /out && tar -xzf /tmp/l30.tgz -C /src --strip-components=1 \
 && cp -r /src/skills/last30days/scripts /out/scripts && cp /src/LICENSE /out/LICENSE \
 && echo "mvanhorn/last30days-skill $LAST30DAYS_COMMIT (MIT)" > /out/PINNED \
 && find /out -name '*.sh' -delete && rm -rf /out/scripts/tests /tmp/l30.tgz /src


FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY config ./config
USER node
EXPOSE 8080
ENTRYPOINT ["node", "dist/services/main.js"]
CMD ["api"]

FROM runtime AS amie
USER root
COPY --from=python /usr/local/bin/python3.12 /usr/local/bin/python3.12
COPY --from=python /usr/local/lib/python3.12 /usr/local/lib/python3.12
COPY --from=python /usr/local/lib/libpython3.12.so.1.0 /usr/local/lib/libpython3.12.so.1.0
# Shared libraries the Python standard library needs (TLS, sqlite, compression).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libssl3 libsqlite3-0 libffi8 libexpat1 libbz2-1.0 liblzma5 zlib1g libuuid1 \
 && rm -rf /var/lib/apt/lists/* \
 && ldconfig && ln -s /usr/local/bin/python3.12 /usr/local/bin/python3 \
 && python3 -c "import ssl, sqlite3, json, urllib.request, concurrent.futures; print('python ok', ssl.OPENSSL_VERSION)"
COPY --from=last30days /out /opt/last30days
ENV AMIE_LAST30DAYS_DIR=/opt/last30days/scripts \
    AMIE_PYTHON=/usr/local/bin/python3.12 \
    LAST30DAYS_ENGINE=python \
    LAST30DAYS_REASONING_PROVIDER=local
RUN chmod -R a-w /opt/last30days
USER node
CMD ["amie-daily"]

# Default target: the services image.
FROM runtime
