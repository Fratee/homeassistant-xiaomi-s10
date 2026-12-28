ARG BUILD_FROM
FROM $BUILD_FROM

RUN apk add --no-cache nodejs npm

WORKDIR /app

COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev

COPY app/src ./src
COPY app/public ./public
COPY app/lovelace ./lovelace
COPY run.sh /run.sh
RUN sed -i 's/\r$//' /run.sh && chmod a+x /run.sh

ENV PORT=3000
ENV HOST=0.0.0.0
ENV DATA_DIR=/data

CMD [ "/run.sh" ]
