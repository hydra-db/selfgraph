#!/usr/bin/env bash
# Usage: db.sh start|wait <store>. start pulls and runs the server store; wait blocks until it answers.
set -euo pipefail

action=$1
store=$2

ready() {
  case $store in
    neo4j) docker exec sg-db cypher-shell -u neo4j -p testpassword123 'RETURN 1' >/dev/null 2>&1 ;;
    memgraph) (echo >/dev/tcp/127.0.0.1/7688) 2>/dev/null ;;
    falkordb) docker exec sg-db redis-cli ping 2>/dev/null | grep -q PONG ;;
    *) true ;;
  esac
}

case $action:$store in
  start:neo4j) docker run -d --name sg-db -e NEO4J_AUTH=neo4j/testpassword123 -p 7687:7687 neo4j:5.26 ;;
  start:memgraph) docker run -d --name sg-db -p 7688:7687 memgraph/memgraph:latest ;;
  start:falkordb) docker run -d --name sg-db -p 6380:6379 falkordb/falkordb:latest ;;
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
