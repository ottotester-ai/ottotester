# The built-in embedding model, ready to serve: llama.cpp's server image
# with the model file already inside, so an install starts it with nothing
# to download.
#
# The release workflow publishes it as the app image's name plus
# -embeddings, with the same tag, for Intel and ARM, once check.sh beside
# this file has shown it serves with no network at all.
# docker-compose.dev.yml builds it from here too, so development and
# installs run the same thing.
#
# The model is all-MiniLM-L6-v2 at F16, about 46 MB; ADR 0035 says why this
# model. It is fetched while the image is built, from a URL pinned to one
# Hugging Face commit, and the build fails unless the file's SHA-256
# fingerprint matches, so a changed or cut-off file can never ship. It is
# inside the image rather than downloaded when the container starts: a
# download at start needs Hugging Face to be up and reachable from every new
# install, and a cut-off one left the service unable to start.
#
# To move to another model, change the URL and the checksum together, and
# DEFAULT_EMBEDDING_MODEL in the server, which names the model.
#
# llama.cpp's vectors for this model are not bit-identical to the
# sentence-transformers ones ADR 0035 measured its thresholds on
# (https://github.com/ggml-org/llama.cpp/issues/5801), so the built-in model
# uses the cautious fallback thresholds until they are measured again.
#
# There are no RUN steps, so the ARM half builds without emulation.

FROM ghcr.io/ggml-org/llama.cpp:server@sha256:5b43086e3ba7ea5794d72904654f6cd41224a9b1c6ac0398f4940ee380d30f23

# ADD gives a fetched file owner-only permissions; 644 lets the server read
# it whatever user the container runs as.
ADD --checksum=sha256:797b70c4edf85907fe0a49eb85811256f65fa0f7bf52166b147fd16be2be4662 --chmod=644 \
    https://huggingface.co/second-state/All-MiniLM-L6-v2-Embedding-GGUF/resolve/544f204f2eaa2d71361ffc74d6df7170285b286a/all-MiniLM-L6-v2-ggml-model-f16.gguf \
    /opt/embedding-model/all-MiniLM-L6-v2-ggml-model-f16.gguf

# The model's license, and where it came from. --chmod so the files are the
# same whichever machine builds the image.
COPY --chmod=644 LICENSE NOTICE /opt/embedding-model/

# The base image checks port 8080, but this server listens on 80, the port
# the app reaches it on (http://embeddings:80). The base image ships curl.
HEALTHCHECK --interval=5s --timeout=5s --start-period=60s --retries=5 \
  CMD ["curl", "-fsS", "http://localhost:80/health"]

# The base image's entrypoint is the server itself, so these are its flags.
# -m serves this one file. That mode ignores the model name in each request,
# so the engine keeps sending DEFAULT_EMBEDDING_MODEL as the vectors'
# identity. --pooling mean matches sentence-transformers, and the server
# returns vectors scaled to length 1. -c 512 covers the model's 512-token
# limit and the engine's batches of up to 64 inputs.
CMD ["-m", "/opt/embedding-model/all-MiniLM-L6-v2-ggml-model-f16.gguf", \
     "--embeddings", "--pooling", "mean", \
     "--host", "0.0.0.0", "--port", "80", \
     "-c", "512", "-b", "512", "-ub", "512"]
