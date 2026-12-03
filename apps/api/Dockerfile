FROM node:24.13.0-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY apps ./apps
COPY packages ./packages
COPY tsconfig.json ./
RUN npm ci --include-workspace-root
RUN npm run build
RUN npm prune --omit=dev --include-workspace-root && rm -rf /app/.npm-cache

FROM node:24.13.0-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0
COPY --from=build --chown=node:node /app /app
RUN mkdir -p /app/.data && chown node:node /app/.data
USER node
EXPOSE 4100
CMD ["node", "--import", "tsx", "apps/api/src/main.ts"]
