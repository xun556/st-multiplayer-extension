FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN npm install --global pnpm@12.5.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile && pnpm --filter @st-mp/room-server... build

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build --chown=node:node /app /app
RUN install -d -o node -g node /var/lib/stmp
USER node
ENV STMP_HOST=0.0.0.0 STMP_PORT=8787 STMP_DB_PATH=/var/lib/stmp/rooms.db
EXPOSE 8787
CMD ["node", "packages/room-server/dist/cli.js"]
