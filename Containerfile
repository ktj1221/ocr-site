# Agentic OCR 가이드 센터
# 서버는 Node.js 내장 모듈만 사용하므로 npm install 단계가 없다.
# (화면용 라이브러리는 public/vendor 에 포함되어 있음)
FROM docker.io/library/node:24-alpine

ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data \
    TZ=Asia/Seoul

WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public

RUN mkdir -p /data && chown -R node:node /data
USER node

VOLUME /data
EXPOSE 8080
CMD ["node", "server/server.js"]
