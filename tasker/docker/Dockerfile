# Supply a trusted, pinned runtime image containing Node >=22.13, OpenCode V2,
# git, curl, bash, util-linux/flock and the project's required tooling.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
WORKDIR /opt/harness
COPY opencode/package.json opencode/package-lock.json ./opencode/
RUN npm ci --ignore-scripts --prefix opencode
ARG TARGETARCH
RUN case "$TARGETARCH" in \
      amd64) arch=x86_64; sha=beab27bcc5e4b64ea11fca87cd3daa039279c037c5f1732e3716ffd4d17027b8 ;; \
      arm64) arch=aarch64; sha=5d62bebc74e1d16691324cbb34639cc3c9b524c4cc23f4fb14c6fe73bae0df0e ;; \
      *) echo "Unsupported TokenSave architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && archive="tokensave-v7.19.1-$arch-linux.tar.gz" \
    && curl --fail --silent --show-error --location \
      "https://github.com/tokensave-dev/tokensave-cli/releases/download/v7.19.1/$archive" -o "/tmp/$archive" \
    && echo "$sha  /tmp/$archive" | sha256sum --check \
    && tar -xzf "/tmp/$archive" -C /usr/local/bin tokensave \
    && rm "/tmp/$archive" \
    && tokensave --version
COPY install.sh ./install.sh
COPY bin/ragsave bin/ragsave-venv.sh ./bin/
COPY ragsave/requirements.txt ./ragsave/requirements.txt
ENV RAGSAVE_MODEL_CACHE=/opt/harness/tasker/search/models \
    RAGSAVE_DEVICE=cpu \
    RAGSAVE_THREADS=2
RUN python3 -c 'import sys; sys.exit(sys.version_info < (3, 12))' \
    && RAGSAVE_HOME=/opt/harness/tasker/search bash ./install.sh --venv
COPY ragsave/ ./ragsave/
RUN export RAGSAVE_HOME=/opt/harness/tasker/search RAGSAVE_DAEMON=0 \
    && fixture="$(mktemp -d)" \
    && git init -q "$fixture" \
    && printf 'Harness semantic search.\n' > "$fixture/fixture.md" \
    && ./bin/ragsave init "$fixture" --quiet \
    && rm -r "$fixture"
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/harness/tasker/browser/browsers
COPY mcp/ ./mcp/
RUN npm install --prefix tasker/browser --ignore-scripts --no-save --no-audit --no-fund \
      "$(node -p "require('./mcp/playwright-tools.json').args.find(arg => arg.startsWith('@playwright/mcp@'))")" \
    && tasker/browser/node_modules/.bin/playwright install --with-deps chromium --no-shell \
    && ln -s "$(node -p "require('./tasker/browser/node_modules/playwright').chromium.executablePath()")" tasker/browser/chromium
COPY ai-hooks/ ./ai-hooks/
COPY tasker/ ./tasker/
COPY bin/ ./bin/
COPY opencode/ ./opencode/
COPY rules/ ./rules/
COPY shell/ ./shell/
COPY skills/ ./skills/
COPY tokensave/ ./tokensave/
RUN chmod +x tasker/docker/entrypoint.sh bin/tasker \
    && node --version && opencode --version && git --version && flock --version \
    && node -e "require('node:sqlite')" \
    && chmod -R a+rX /opt/harness
ENV HOME=/home/tasker
ENTRYPOINT ["/opt/harness/tasker/docker/entrypoint.sh"]
