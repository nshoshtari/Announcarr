# TrueNAS SCALE community catalog — preparation status

Done (catalog prerequisites):
- Single multi-stage image, `linux/amd64` + `linux/arm64`, published to GHCR with semver tags by `.github/workflows/release.yml`.
- Non-root user (uid/gid 1000 `node`), no privileges, no Docker socket, no host paths other than the persistent volume.
- Persistent data in `/config`; HTTP port via `PORT`; container `HEALTHCHECK` against `/health`.
- Deployment config via environment variables only (`PORT`, `LOG_LEVEL`, optional initial credentials); everything else is in the UI.
- MIT license, committed `package-lock.json`, `npm ci` builds, Renovate configuration.

Still to do (not started — requires the current catalog's app schema and review process in the `truenas/apps` repository):
- Create the app definition under `ix-dev/community/announcarr/` following the catalog's current templates (storage: one ixVolume or host path mounted at `/config` owned by 1000:1000; port; optional username/password env).
- Pin the image to a released tag/digest and add an icon and screenshots.
- Test installation on a TrueNAS SCALE system and confirm the storage permissions (`chown 1000:1000`) work with the chosen volume type.
