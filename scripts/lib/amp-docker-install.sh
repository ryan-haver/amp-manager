#!/bin/bash
# Installed only in a new Docker lab. The host does not run getamp or a daemon.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
test "$(id -u)" = 0
test -e /.dockerenv
test "$(hostname)" = amp-lab
useradd -G tty -d /home/amp -m -s /bin/bash -u 1001 amp
test "$(id -u amp)" = 1001
apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30 -o APT::Update::Error-Mode=any -qq update
apt-get install -y -qq --no-install-recommends ca-certificates curl iproute2 procps python3 openssl libicu74 libssl3t64 libgssapi-krb5-2 libsqlite3-0 locales tzdata >/dev/null
echo 'Ubuntu prerequisites ready'
key=/usr/share/keyrings/cdn-repo.c7rs.com.gpg
curl --proto '=https' -fsS --retry 2 https://cdn-repo.c7rs.com/archive.key -o "$key"
printf '%s  %s\n' 0be6a8ef5b0abea49ce5c65ba3dc54d81fb9150e025b07fc9c0c83368b69285f "$key" | sha256sum -c -
printf '%s\n' 'deb [arch=amd64 signed-by=/usr/share/keyrings/cdn-repo.c7rs.com.gpg] https://cdn-repo.c7rs.com/ debian/' > /etc/apt/sources.list.d/cubecoders.list
apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30 -o APT::Update::Error-Mode=any -qq update
apt-cache policy ampinstmgr
apt-get install -y -qq --no-install-recommends 'ampinstmgr=2.8.0.10' >/dev/null
test "$(dpkg-query -W -f='${Version}' ampinstmgr)" = 2.8.0.10
