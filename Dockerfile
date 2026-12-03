FROM node:22-alpine

WORKDIR /app

COPY package.json ./
COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY scripts ./scripts

ENV NODE_ENV=production
ENV DATA_DIR=/data
EXPOSE 3124

CMD ["node", "server.js"]
