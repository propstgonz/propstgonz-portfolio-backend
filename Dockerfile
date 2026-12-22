FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Node runs the TypeScript directly: nothing to build
COPY src ./src
COPY seed ./seed

# uid 1000, the owner of the mounted folder on the server
USER node
CMD ["node", "src/index.ts"]
