# Collector + dashboard image (node:sqlite needs Node >= 22.13)
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
RUN apk add --no-cache tini
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY bin ./bin
COPY src ./src
COPY examples ./examples
COPY .env.example ./
RUN mkdir -p /data && chown node:node /data
USER node
ENV DB_FILE=/data/logtrack.db PORT=4600 LOGTRACK_SKIP_DOTENV=1
EXPOSE 4600
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:4600/health || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "bin/logtrack.js", "serve"]
