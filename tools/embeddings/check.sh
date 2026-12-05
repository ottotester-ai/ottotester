#!/usr/bin/env bash
# Builds the embeddings image for each platform given, and shows it serves
# with no network at all, so the model really is inside it.
#
#   tools/embeddings/check.sh linux/amd64 linux/arm64
#
# For each platform: build the image into the local Docker, start it with
# --network none, wait for the image's own health check to say healthy, then
# ask for 3 vectors from inside the container (with no network, nothing
# outside can reach it) and check each has 384 numbers. Running the ARM
# image on an Intel machine needs emulation set up first, as the workflows
# do with docker/setup-qemu-action.
#
# The embeddings smoke workflow runs it on pull requests, and the release
# workflow runs it before it pushes the image, so both test it the same way.
# Needs Docker with buildx, and node to read the answer.

set -euo pipefail

DIR=$(cd "$(dirname "$0")" && pwd)
[ "$#" -gt 0 ] || { echo "Usage: $0 <platform>...   for example: $0 linux/amd64 linux/arm64" >&2; exit 2; }

# The name the engine sends. The server ignores it (it serves its one model),
# so this only mirrors a real request.
BODY='{"input":["hello world","a second sentence","a third one"],"model":"second-state/All-MiniLM-L6-v2-Embedding-GGUF:F16"}'

NAME=""
remove() { [ -z "$NAME" ] || docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap remove EXIT

for PLATFORM in "$@"; do
  ARCH=${PLATFORM##*/}
  IMAGE="ottotester-embeddings-check:$ARCH"
  NAME="ottotester-embeddings-check-$ARCH"
  echo "::group::$PLATFORM"

  docker buildx build --platform "$PLATFORM" --load -t "$IMAGE" "$DIR"
  remove
  docker run -d --name "$NAME" --platform "$PLATFORM" --network none "$IMAGE" >/dev/null

  # Healthy usually takes seconds. ARM under emulation is much slower, so
  # the budget is ten minutes.
  status=""
  for _ in $(seq 1 120); do
    status=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$NAME")
    [ "$status" = healthy ] && break
    if [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" != true ]; then
      echo "The container stopped on $PLATFORM. Its log:"
      docker logs "$NAME" 2>&1 | tail -40
      exit 1
    fi
    sleep 5
  done
  if [ "$status" != healthy ]; then
    echo "Not healthy on $PLATFORM after ten minutes (last health status: $status). Its log:"
    docker logs "$NAME" 2>&1 | tail -40
    exit 1
  fi

  ANSWER=$(docker exec "$NAME" curl -fsS -H 'Content-Type: application/json' -d "$BODY" http://localhost:80/v1/embeddings) || {
    echo "The embeddings request failed on $PLATFORM. Its log:"
    docker logs "$NAME" 2>&1 | tail -40
    exit 1
  }
  printf '%s' "$ANSWER" | node -e '
    let s = ""
    process.stdin.on("data", (c) => (s += c)).on("end", () => {
      const data = JSON.parse(s).data ?? []
      const sizes = data.map((d) => d.embedding?.length)
      if (sizes.length !== 3 || !sizes.every((n) => n === 384)) {
        console.error(`Expected 3 vectors of 384 numbers, got sizes ${JSON.stringify(sizes)}`)
        process.exit(1)
      }
    })
  ' || { echo "Answer on $PLATFORM: ${ANSWER:0:500}"; exit 1; }

  echo "OK on $PLATFORM: healthy, and 3 vectors of 384 numbers with no network"
  remove
  NAME=""
  echo "::endgroup::"
done
