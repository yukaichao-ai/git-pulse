# syntax=docker/dockerfile:1
ARG NGINX_IMAGE=ghcr.io/nginx/nginx-unprivileged:stable-alpine
FROM ${NGINX_IMAGE}

LABEL org.opencontainers.image.title="Git Pulse" \
      org.opencontainers.image.description="Animated, browser-authenticated GitHub branch monitor" \
      org.opencontainers.image.version="0.5.1" \
      org.opencontainers.image.source="https://github.com/yukaichao-ai/git-pulse"

# The context is an allowlist: no tests, credentials or project snapshots.
COPY --chown=101:101 nginx.conf /etc/nginx/nginx.conf
COPY --chown=101:101 index.html style.css flow.css connections.css app.js core.js api.js cache.js sync.js lexical.js flow.js config.js profiles.js connections.js motion.js favicon.svg /srv/git-pulse/

USER 101:101
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -q -T 2 -O /dev/null http://127.0.0.1:8080/healthz || exit 1

# Skip the upstream entrypoint's config mutations to support a read-only root.
ENTRYPOINT ["nginx"]
CMD ["-g", "daemon off;"]
