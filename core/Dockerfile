# Clean v2 Emscripten C11 Core Builder (ADR v3.1 D13, D14)
# Pins EmulatorJS/mupen64plus-libretro-nx + Berkeley SoftFloat 3e.
# Explicitly excludes RetroArch, EmulatorJS, taint maps, and Asyncify.
FROM --platform=linux/amd64 emscripten/emsdk:4.0.10@sha256:90b757eb11fa9a0e3ce4d2d9f76d932a56018e4accc37b5a28b2783751e60eb7

RUN apt-get update && apt-get install -y --no-install-recommends \
    git make python3 pkg-config ca-certificates curl patch \
    && rm -rf /var/lib/apt/lists/*

ENV KN_MUPEN_SHA="4a3925d2861f17719586dffb178c1dd5339d3a68"
ENV KN_SOFTFLOAT_SHA="b64af41c3276f97f0e181920400ee056b9c88037"

WORKDIR /core
COPY . /core
RUN chmod +x /core/build.sh
ENTRYPOINT ["bash", "/core/build.sh"]
