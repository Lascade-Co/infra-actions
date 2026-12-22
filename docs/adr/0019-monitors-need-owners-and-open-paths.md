# Every monitored droplet has owners, and monitored paths are open

A droplet that gets a monitor must list `owners:` (so every alert reaches a person), and the monitored path must be reachable without a login, otherwise the monitor stays green on the login page. Health is watched by a separate monitoring service fed from the droplet files, not by the tool itself.
