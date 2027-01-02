# 作業場のイメージの見本。sshd と git と、仕事で使う道具を入れる。鍵は入れない（ホスト鍵と、入ってよい人の公開鍵は、Pod が Secret から受け取る）。
FROM node:26.15.1-trixie
RUN apt-get update && apt-get install --yes --no-install-recommends openssh-server && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_*
# パスワードではだれも入れない。「*」は、鍵でなら入れるという印。
RUN useradd --create-home --uid 10000 --shell /bin/bash --password '*' bot && mkdir -p /run/sshd
RUN npm install --global pnpm@12.31.0
RUN printf '%s\n' \
    'Port 2222' 'HostKey /etc/workspace-sshd/host/ssh_host_ed25519_key' 'AuthorizedKeysFile /etc/workspace-sshd/authorized_keys' \
    'AllowUsers bot' 'PermitRootLogin no' 'PasswordAuthentication no' 'KbdInteractiveAuthentication no' 'UsePAM no' 'PidFile none' \
    > /etc/ssh/sshd_config
CMD ["/usr/sbin/sshd", "-D", "-e"]
