FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4455 DATA_DIR=/data
RUN mkdir /data && chown node:node /data
COPY package.json server.js ./
COPY public ./public
USER node
VOLUME /data
EXPOSE 4455
CMD ["node", "server.js"]
