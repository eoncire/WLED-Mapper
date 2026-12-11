FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server ./server
COPY public ./public

ENV NODE_ENV=production
ENV PORT=3000
ENV HTTPS_PORT=3443

EXPOSE 3000 3443

VOLUME ["/app/data", "/app/.certs"]

CMD ["node", "server/index.js"]
