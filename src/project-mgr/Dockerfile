FROM node:20-alpine

RUN apk add --no-cache git openssh-client gnupg

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY . .

EXPOSE 3000

CMD ["node", "server.js"]
