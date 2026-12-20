// The reviewed systemd units from Lascade-Co/infra-agent packaging/, copied verbatim. The remote
// installer writes exactly these bytes; test/monitoring/remote.test.ts pins their SHA-256 to the
// reviewed packaging files, so a change here needs the same review as a change there.

/** packaging/infra-agent.service: the unprivileged main agent. */
export const AGENT_UNIT = `# Installed by the reviewed infra apply job. Pilot limits; measure before acceptance.
[Unit]
Description=infra-agent node monitoring
Documentation=https://github.com/Lascade-Co/infra-agent
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=10min
StartLimitBurst=5

[Service]
Type=exec
User=infra-agent
Group=infra-agent
ExecStart=/opt/infra-agent/current/infra-agent run --config /etc/infra-agent/config.yaml
Restart=on-failure
RestartSec=15s
TimeoutStopSec=20s
WorkingDirectory=/var/lib/infra-agent/state

# Resource limits: no swap dependency, bounded threads and descriptors.
MemoryMax=96M
MemoryHigh=80M
MemorySwapMax=0
Environment=GOMEMLIMIT=64MiB GOMAXPROCS=2 GODEBUG=madvdontneed=1
TasksMax=64
LimitNOFILE=1024
LimitCORE=0
CPUQuota=50%

# Private writable state only; installed config and binaries are read-only.
StateDirectory=infra-agent/state infra-agent/recordings
StateDirectoryMode=0700
# Readiness lives only for the current invocation: removed on every stop,
# crash, OOM kill and failed start, and recreated empty before each start.
RuntimeDirectory=infra-agent
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=no
UMask=0077
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
PrivateIPC=yes
PrivateUsers=yes
ProtectProc=invisible
ProtectHostname=yes
ProtectClock=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
InaccessiblePaths=-/run/docker.sock -/var/run/docker.sock -/run/containerd -/root
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
RestrictSUIDSGID=yes
RestrictRealtime=yes
RestrictNamespaces=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
RemoveIPC=yes
KeyringMode=private
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallFilter=~@privileged @resources @mount @swap @reboot @module @raw-io @debug @cpu-emulation @obsolete @clock
SystemCallErrorNumber=EPERM

# Outbound HTTPS plus the loopback-only OTLP listener. No remote inbound listener.
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
SocketBindDeny=any
SocketBindAllow=tcp:4318
IPAddressDeny=link-local multicast

[Install]
WantedBy=multi-user.target
`;

/** packaging/infra-agent-docker-events.service: the root helper, installed only when Docker inputs are selected. */
export const HELPER_UNIT = `# Install only for opted-in workloads. The main unit never needs Docker access.
[Unit]
Description=infra-agent private Docker lifecycle and host evidence reader
After=local-fs.target systemd-journald.service
Before=infra-agent.service
StartLimitIntervalSec=10min
StartLimitBurst=5

[Service]
Type=exec
User=root
Group=infra-agent
ExecStart=/opt/infra-agent/current/infra-agent docker-events
Restart=on-failure
RestartSec=15s
TimeoutStopSec=15s
RuntimeDirectory=infra-agent-docker-events
RuntimeDirectoryMode=0750
RuntimeDirectoryPreserve=no
StateDirectory=infra-agent-docker-events
StateDirectoryMode=0700
UMask=0077
MemoryMax=64M
MemoryHigh=48M
MemorySwapMax=0
Environment=GOMEMLIMIT=32MiB GOMAXPROCS=2 GODEBUG=madvdontneed=1
TasksMax=32
CPUQuota=25%
LimitNOFILE=128
LimitCORE=0

# AF_UNIX only; no telemetry listener, sender, deployment credentials or
# application access. Docker socket access remains root-equivalent.
PrivateNetwork=yes
RestrictAddressFamilies=AF_UNIX
IPAddressDeny=any
SocketBindDeny=any
NoNewPrivileges=yes
# Read the verified Gunicorn error.log even when owned by the container user.
CapabilityBoundingSet=CAP_DAC_READ_SEARCH
AmbientCapabilities=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
PrivateIPC=yes
ProtectProc=invisible
ProtectHostname=yes
ProtectClock=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
InaccessiblePaths=-/etc/infra-agent/credentials.env -/run/infra-agent -/var/lib/infra-agent -/run/containerd -/var/lib/docker/overlay2 -/var/lib/docker/swarm -/etc/ssh -/etc/shadow
ReadOnlyPaths=-/var/lib/docker -/sys/fs/cgroup -/etc/infra-agent
RestrictSUIDSGID=yes
RestrictRealtime=yes
RestrictNamespaces=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
RemoveIPC=yes
KeyringMode=private
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallFilter=~@privileged @resources @mount @swap @reboot @module @raw-io @debug @cpu-emulation @obsolete @clock
SystemCallErrorNumber=EPERM

[Install]
WantedBy=multi-user.target
`;
