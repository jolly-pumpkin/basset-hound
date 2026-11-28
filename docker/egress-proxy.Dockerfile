# Egress proxy for Basset sandboxes: allows only the hosts in ALLOW_HOSTS.
ARG BASE=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
FROM ${BASE}
COPY egress-proxy/proxy.mjs /proxy/proxy.mjs
USER node
EXPOSE 3128
CMD ["node", "/proxy/proxy.mjs"]
