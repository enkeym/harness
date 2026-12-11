# Supply a trusted, pinned runtime image containing Node >=22.13, OpenCode V2,
# git, curl, bash, util-linux/flock and the project's required tooling.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
WORKDIR /opt/harness
COPY opencode/package.json opencode/package-lock.json ./opencode/
RUN npm ci --ignore-scripts --prefix opencode
COPY ai-hooks/ ./ai-hooks/
COPY autopilot/ ./autopilot/
COPY bin/ ./bin/
COPY mcp/ ./mcp/
COPY opencode/ ./opencode/
COPY ragsave/ ./ragsave/
COPY rules/ ./rules/
COPY shell/ ./shell/
COPY skills/ ./skills/
COPY tokensave/ ./tokensave/
COPY install.sh ./install.sh
RUN chmod +x autopilot/docker/entrypoint.sh bin/autopilot \
    && node --version && opencode --version && git --version && flock --version \
    && node -e "require('node:sqlite')" \
    && chmod -R a+rX /opt/harness
ENV HOME=/home/autopilot
ENTRYPOINT ["/opt/harness/autopilot/docker/entrypoint.sh"]
