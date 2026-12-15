FROM node:24-alpine
WORKDIR /app
COPY package.json server.js mock-upstream.js ./
COPY lib ./lib
COPY public ./public
EXPOSE 3000
ENV HOST=0.0.0.0 PORT=3000
CMD ["node", "server.js"]
