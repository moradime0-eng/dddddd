# syntax=docker/dockerfile:1

###############################################################################
# NikPal Web — Angular 22 static build served by nginx
#
# Build context is this directory:
#   docker build -t nikpal-web:local -f frontend/nikpal-frontend/Dockerfile \
#                frontend/nikpal-frontend
#
# NOTE: this container does NOT proxy /api. Requests for /api are matched and
# forwarded to the backend service by the edge router (Traefik) before they ever
# reach this server, so nginx only serves the SPA and falls back to index.html.
###############################################################################

# ------------------------------- build stage --------------------------------
FROM node:24-alpine AS build

WORKDIR /app

# Install dependencies first so this layer stays cached across code-only changes.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# Copy sources and produce the production bundle.
COPY . ./
RUN npm run build


# ------------------------------ runtime stage -------------------------------
FROM nginx:1.27-alpine AS runtime

# `@angular/build:application` emits to dist/<project>/browser
COPY --from=build /app/dist/nikpal-frontend/browser/ /usr/share/nginx/html/
COPY nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget --quiet --spider http://127.0.0.1/healthz || exit 1

CMD ["nginx", "-g", "daemon off;"]