# Supply a trusted, pinned runtime image containing Node >=22.13, OpenCode V2,
# git, curl, bash, util-linux/flock and the project's required tooling.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
WORKDIR /opt/harness
COPY opencode/package.json opencode/package-lock.json ./opencode/
RUN npm ci --ignore-scripts --prefix opencode
COPY . .
RUN chmod +x autopilot/docker/entrypoint.sh bin/autopilot \
    && node --version && opencode --version && git --version && flock --version \
    && node -e "require('node:sqlite')" \
    && chmod -R a+rX /opt/harness
ENV HOME=/home/autopilot
ENTRYPOINT ["/opt/harness/autopilot/docker/entrypoint.sh"]
