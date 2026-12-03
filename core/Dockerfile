# Clean v2 Emscripten C11 Core Builder (ADR v3.1 D13, D14)
# Pins EmulatorJS/mupen64plus-libretro-nx + SoftFloat 3e.
# Explicitly excludes RetroArch, EmulatorJS, taint maps, and Asyncify.
FROM emscripten/emsdk:4.0.10

RUN apt-get update && apt-get install -y --no-install-recommends \
    git make python3 pkg-config ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /core
COPY . /core
ENTRYPOINT ["bash", "/core/build.sh"]
