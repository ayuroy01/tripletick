FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY web web
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production TT_HOST=0.0.0.0 TT_DATA_DIR=/data
COPY package*.json ./
RUN npm ci --omit=dev
COPY server server
COPY --from=build /app/web/dist web/dist
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 4310
# Run node directly, not through npm, so it receives the stop signal and can shut down cleanly.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4310)+'/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "server/src/index.ts"]
