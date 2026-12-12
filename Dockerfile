# Runs as a systemd "system container" on the MIE Opensource Proxmox cluster (Launchpad).
# Base image ships Node.js 24 (node:sqlite built in) with systemd as PID 1.
FROM ghcr.io/mieweb/opensource-server/nodejs:latest

WORKDIR /opt/jeopardy-host
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
COPY scripts ./scripts

RUN mkdir -p /var/lib/jeopardy-host
COPY deploy/jeopardy-host.service /etc/systemd/system/jeopardy-host.service
RUN systemctl enable jeopardy-host.service

ENV PORT=3000 DB_PATH=/var/lib/jeopardy-host/jeopardy.db NODE_ENV=production
EXPOSE 3000
LABEL org.mieweb.opensource-server.services.http.default-port=3000
LABEL org.opencontainers.image.source=https://github.com/mieweb/jeopardy-host
