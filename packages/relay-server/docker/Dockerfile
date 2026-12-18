FROM node:22-alpine
WORKDIR /app
COPY packages/protocol ./packages/protocol
COPY packages/relay-server ./packages/relay-server
ENV HOST=0.0.0.0
ENV PORT=8787
EXPOSE 8787
CMD ["node", "packages/relay-server/src/bin.mjs"]
