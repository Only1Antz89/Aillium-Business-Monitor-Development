# ABMD services image. One image, role chosen by the first argument
# (api | ingestion | mcp | orchestrator). Runs as a non-root user.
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

FROM node:22-bookworm-slim AS services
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

# ── Market intelligence job (AMIE) ─────────────────────────────────────────
# Build with: docker build --target amie -t <repo>/abmd-amie:<tag> .
# Last30Days is pinned to a reviewed release commit and its licence is kept.
FROM python:3.12-slim-bookworm AS last30days
ARG LAST30DAYS_REPO=https://github.com/mvanhorn/last30days-skill.git
ARG LAST30DAYS_COMMIT=9549d211bc68559e42d29463c6febee29d57a193
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
RUN git clone --filter=blob:none "$LAST30DAYS_REPO" /opt/last30days \
 && cd /opt/last30days && git checkout --detach "$LAST30DAYS_COMMIT" \
 && test "$(git rev-parse HEAD)" = "$LAST30DAYS_COMMIT" \
 && rm -rf .git media assets docs fixtures tests rust mcp

FROM python:3.12-slim-bookworm AS amie
ENV NODE_ENV=production \
    AMIE_PYTHON=/usr/local/bin/python3 \
    AMIE_LAST30DAYS_SCRIPT=/opt/last30days/skills/last30days/scripts/last30days.py \
    PYTHONDONTWRITEBYTECODE=1
COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=last30days /opt/last30days /opt/last30days
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY config ./config
RUN useradd --create-home --uid 1001 amie && node --version && python3 --version
USER amie
ENTRYPOINT ["node", "dist/services/main.js"]
CMD ["amie-job"]
