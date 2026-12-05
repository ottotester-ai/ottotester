# The demo application a first run tests against.
#
# OrangeHRM, in one container. The official `orangehrm/orangehrm` image is
# app-only and needs a database beside it; this layers MariaDB and supervisor
# on top and installs OrangeHRM headlessly through its own
# `installer/cli_install.php` on first boot. One container, one service in the
# compose file, no external database to wire up.
#
# OrangeHRM is GPL-3.0-or-later, and we do not own it. Its code is not copied
# into this repository: the base image is pulled at build time. The setup
# files here are ours, and they come under OrangeHRM's license too. LICENSE
# is OrangeHRM's own, copied word for word from the tag of the version pinned
# below; copy it again from the new tag whenever the pin moves. NOTICE says
# those terms cover only this demo app, not OttoTester. The image carries
# both.
#
#   From the host:      http://localhost:8080
#   From the backend:   http://demo   (same compose network, port 80)
#   Sign in:            Admin / Ohrm@1423
#
# Those credentials are not ours to choose. OrangeHRM's shipped
# `cli_install_config.yaml` sets them, and the installer reads it.
#
# Pinned by digest rather than by `latest`. A moving tag would let an upstream
# release change what a newcomer's first run does, and change what the
# model-comparison numbers were measured against, without anything here moving.
# This digest is OrangeHRM 5.9 (`OHRM_VERSION` in the image).
FROM orangehrm/orangehrm@sha256:d692780efbb118b1ede754cfb153057baecf4c4c5f84627621ed015cf837ac28

USER root
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends mariadb-server supervisor procps; \
    rm -rf /var/lib/apt/lists/*; \
    mkdir -p /var/log/supervisor

COPY supervisord.conf /etc/supervisor/conf.d/orangehrm.conf
COPY entrypoint.sh /usr/local/bin/ohrm-entrypoint.sh
COPY ohrm-reset.sh /usr/local/bin/ohrm-reset
COPY LICENSE NOTICE /usr/share/doc/ottotester-demo/
# Strip any CRLF (files authored on Windows) so the shebang + conf parse in Linux.
RUN sed -i 's/\r$//' /usr/local/bin/ohrm-entrypoint.sh /usr/local/bin/ohrm-reset /etc/supervisor/conf.d/orangehrm.conf; \
    chmod +x /usr/local/bin/ohrm-entrypoint.sh /usr/local/bin/ohrm-reset

EXPOSE 80
ENTRYPOINT ["/usr/local/bin/ohrm-entrypoint.sh"]
