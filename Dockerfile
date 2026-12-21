FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7
ENV PATH="/usr/lib/postgresql/17/bin:${PATH}" WRANGLER_SEND_METRICS=false
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates postgresql-17 && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@10.28.2 && mkdir /app && chown node:node /app
WORKDIR /app
USER node
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# Optional Linux x86-64 CPU model for reviewers without a separate provider.
ARG WITH_MODEL=0
USER root
RUN if [ "$WITH_MODEL" = 1 ]; then \
      test "$(uname -m)" = x86_64 && apt-get update \
      && apt-get install -y --no-install-recommends curl bzip2 && rm -rf /var/lib/apt/lists/* \
      && curl -fsSL --retry 3 https://micro.mamba.pm/api/micromamba/linux-64/2.10.0 -o /tmp/mm.tar.bz2 \
      && echo '9a97976244929bbae28fb1fae504e74a3e7e6d1932870e3a03321f01b7fbd07b  /tmp/mm.tar.bz2' | sha256sum -c - \
      && tar -xjf /tmp/mm.tar.bz2 -C /usr/local bin/micromamba && rm /tmp/mm.tar.bz2; \
    fi
USER node
COPY --chown=node:node review/model.sh review/llama-linux-64.txt review/
RUN if [ "$WITH_MODEL" = 1 ]; then bash review/model.sh --prepare && micromamba clean --all --yes; fi
COPY --chown=node:node . .
ENV REVIEW_BIND=0.0.0.0 REVIEW_LOCAL_MODEL=${WITH_MODEL}
EXPOSE 15173
ENTRYPOINT ["bash", "review/run.sh"]
CMD ["check"]
