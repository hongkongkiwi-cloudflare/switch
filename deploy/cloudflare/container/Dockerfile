# Switch server (core + dashboard) as a Cloudflare Container.
#
# Thin wrapper: the published GHCR image already serves the API and the
# operator dashboard on one port (8000) via GATEWAY_UI_DIR, so one container
# is the whole server. Postgres and skill-file storage are external (Neon, R2)
# because Cloudflare Container disk is ephemeral and resets on every stop.
#
# Bump CORE_VERSION to the latest stable server release from
# https://github.com/sandbox-quantum/switch/releases (tag switch-vX.Y.Z).
ARG CORE_VERSION=0.33.4
FROM ghcr.io/sandbox-quantum/switch-core:${CORE_VERSION}
