# Applies are all-or-nothing

An apply stops before writing anything if any check or plan stage failed, and frozen droplets are planned but never applied. A partial apply across providers (a firewall without its tunnel route, or the reverse) could cut a site off, so a failed stage blocks everything instead.
