FROM node:26.15.1-alpine3.25
RUN apk add --no-cache bash curl git nano && mkdir /app
WORKDIR /app
ENV NPM_CONFIG_LOGLEVEL=warn
ENV PATH=$PATH:/app/node_modules/.bin
