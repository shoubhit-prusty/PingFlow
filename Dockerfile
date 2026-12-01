# PingFlow image. One image, several roles: the default command runs the API;
# docker-compose overrides it for the workers and the migration job.
FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

# Dependencies first: this layer is cached until package*.json change.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public
COPY scripts ./scripts

# Don't run as root inside the container.
USER node

EXPOSE 3000
# Node is PID 1 and handles SIGTERM itself (graceful shutdown in server.js).
CMD ["node", "src/server.js"]
