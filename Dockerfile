# NIGHTSYNC. Build from the repo root: docker build -t nightsync:local .
FROM node:26.15.0-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:26.15.0-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY sql ./sql
COPY networks ./networks
USER node
ENTRYPOINT ["node", "dist/main.js"]
CMD ["sync"]
