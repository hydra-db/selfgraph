#!/usr/bin/env bash
# Usage: db.sh start|wait <store>. start pulls and runs the server store; wait blocks until it answers.
# HydraDB serves Bolt on $HYDRADB_PORT, the port the SDK's test helpers use: 17687 in Python, 17688 in TypeScript.
set -euo pipefail

action=$1
store=$2
hydradb_image=ghcr.io/hydra-db/hydradb:0.6.0@sha256:dad3ed19f3dd4ceb8d2e304a6e2bcc23259faef107aabbfd04c0d93b9caf5ae7
hydradb_token=local-dev-auth-token-32-characters-long

start_hydradb() {
  local dir="${RUNNER_TEMP:-/tmp}/hydradb-$HYDRADB_PORT"
  mkdir -p "$dir/data"
  printf '%s\n' "$hydradb_token" > "$dir/auth-token"
  chmod 600 "$dir/auth-token"
  sudo chown -R 10001:10001 "$dir"
  docker run -d --name sg-db -p "127.0.0.1:$HYDRADB_PORT:7687" -p 127.0.0.1::9090 \
    -v "$dir/data:/data" -v "$dir/auth-token:/run/secrets/auth-token:ro" \
    -e CLOUD_PROVIDER=local -e LOCAL_PATH=/data -e GRAPH_NAMESPACE=default -e GRAPH_ID=default \
    -e GRAPH_CELL_ID=cell-0 -e GRAPH_CELLS=cell-0 -e GRAPH_NODE_ID=node-0 \
    -e GRAPH_ADVERTISED_BOLT_ADDR="127.0.0.1:$HYDRADB_PORT" -e GRAPH_BOLT_NODE_ADDRESSES="node-0=127.0.0.1:$HYDRADB_PORT" \
    -e GRAPH_AUTH_TOKEN_FILE=/run/secrets/auth-token -e GRAPH_ALLOW_PLAINTEXT=true "$hydradb_image"
}

ready() {
  case $store in
    neo4j) docker exec sg-db cypher-shell -u neo4j -p testpassword123 'RETURN 1' >/dev/null 2>&1 ;;
    memgraph) (echo >/dev/tcp/127.0.0.1/7688) 2>/dev/null ;;
    falkordb) grep -q PONG <<<"$(docker exec sg-db redis-cli ping 2>/dev/null)" ;;
    hydradb) curl -fsS "http://$(docker port sg-db 9090/tcp 2>/dev/null | head -n 1)/readyz" >/dev/null 2>&1 ;;
    *) true ;;
  esac
}

case $action:$store in
  start:neo4j) docker run -d --name sg-db -e NEO4J_AUTH=neo4j/testpassword123 -p 7687:7687 neo4j:5.26 ;;
  start:memgraph) docker run -d --name sg-db -p 7688:7687 memgraph/memgraph:latest ;;
  start:falkordb) docker run -d --name sg-db -p 6380:6379 falkordb/falkordb:latest ;;
  start:hydradb) start_hydradb ;;
  start:*) ;;
  wait:*)
    for _ in $(seq 1 240); do
      ready && exit 0
      sleep 1
    done
    cat "${RUNNER_TEMP:-/tmp}/db.log" || true
    docker logs sg-db || true
    exit 1
    ;;
  *)
    echo "usage: db.sh start|wait <store>" >&2
    exit 2
    ;;
esac
