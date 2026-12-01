# syntax=docker/dockerfile:1
# Builds Portico as a single executable, then copies the executable into a small Debian image. Everything Portico keeps (the
# databases, and signing.key until PORTICO_SIGNING_KEY is set) lives in /data, so the image needs no config mount. The
# keys (PORTICO_SECRETS_KEY, PORTICO_SIGNING_KEY) come from the environment the container runs in, never the image.
FROM oven/bun:1.4.4 AS build
WORKDIR /src
COPY package.json bun.lock ./
COPY server/package.json server/package.json
COPY plugin-claude-code/package.json plugin-claude-code/package.json
RUN bun install --frozen-lockfile
COPY server server
# portico join and portico leave reuse the plugin's code (plugin-claude-code/src/cli-run.ts), and Portico serves the Codex
# bridge built from plugin-claude-code/src/codex/, so the build needs that folder too.
COPY plugin-claude-code/src plugin-claude-code/src
RUN bun server/scripts/bundle-client.ts && bun build server/src/cli.ts --compile --no-compile-autoload-bunfig --outfile /out/portico

FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --user-group --home-dir /data --no-create-home portico \
 && mkdir -p /data \
 && chown portico:portico /data
# The executable sits outside PATH. /usr/local/bin/portico is the launcher, so `portico setup` from a shell on the host
# (Render's shell, fly ssh console, docker exec) runs as the portico user with the same settings as the server.
COPY --from=build /out/portico /usr/local/lib/portico/portico
COPY docker/entrypoint.sh /usr/local/bin/portico
RUN chmod 755 /usr/local/bin/portico /usr/local/lib/portico/portico
# The git commit the image was built from, answered by GET /healthz: docker build --build-arg PORTICO_COMMIT=$(git rev-parse HEAD)
ARG PORTICO_COMMIT=unknown
ENV PORT=8790 PORTICO_DATA_DIR=/data PORTICO_COMMIT=$PORTICO_COMMIT
WORKDIR /data
EXPOSE 8790
VOLUME ["/data"]
ENTRYPOINT ["/usr/local/bin/portico"]
CMD ["serve"]
