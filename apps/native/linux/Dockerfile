# Ubuntu 24.04 amd64. Refresh the digest and runtime libraries with security updates.
FROM ubuntu:24.04@sha256:2cdbdced2e493da98397988c0b9d4da21e8d4e4294a9bda51ee17d2df95e246a
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates curl file binutils desktop-file-utils pkg-config \
    libgtk-3-dev librsvg2-dev libwebkit2gtk-4.1-0 libayatana-appindicator3-1 \
    libsecret-1-0 libgtk-layer-shell0 glib-networking && rm -rf /var/lib/apt/lists/*

# Use the same linuxdeploy, AppRun and GTK plugin as tauri-bundler.
# Supply the runtime explicitly to avoid appimagetool fetching a moving release.
WORKDIR /opt/tools
RUN set -eu; \
    fetch() { \
      curl --retry 4 -fsSL "$1" -o "$2"; \
      echo "$3  $2" | sha256sum --check; \
      chmod 755 "$2"; \
    }; \
    fetch https://github.com/tauri-apps/binary-releases/releases/download/linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage \
      linuxdeploy.AppImage 36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62; \
    fetch https://github.com/tauri-apps/binary-releases/releases/download/apprun-old/AppRun-x86_64 \
      AppRun f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f; \
    fetch https://raw.githubusercontent.com/tauri-apps/tauri/tauri-bundler-v2.8.0/crates/tauri-bundler/src/bundle/linux/appimage/linuxdeploy-plugin-gtk.sh \
      linuxdeploy-plugin-gtk.sh 12c2c3ce82831dd75812937a2465fa76e686aac008b6acfcc382ec795094974e; \
    fetch https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage \
      appimagetool.AppImage ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0; \
    fetch https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64 \
      runtime-x86_64 2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d
ENV PATH="/opt/tools:${PATH}" APPIMAGE_EXTRACT_AND_RUN=1 ARCH=x86_64
