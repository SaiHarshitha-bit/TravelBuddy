FROM node:18-alpine
WORKDIR /app
COPY --chown=node:node package*.json ./
RUN npm install --omit=dev
COPY --chown=node:node . .
USER node
ENV PORT=7860
EXPOSE 7860
CMD ["node", "server.cjs"]
