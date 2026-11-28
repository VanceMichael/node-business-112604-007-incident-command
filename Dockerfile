FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d
WORKDIR /app
COPY --chown=node:node . .
RUN mkdir -p /home/node/state /home/node/drill && chown node:node /home/node/state /home/node/drill
USER node
ENV PEER_HOST=0.0.0.0
ENV PEER_STATE=/tmp/peer/state.json
ENV DRILL_HOST=0.0.0.0
ENV DRILL_DATA_DIR=/home/node/drill
EXPOSE 4300 4400
# 默认启动接处警协同后端；车端替身可用 npm run peer 启动。
CMD ["npm", "run", "start"]
