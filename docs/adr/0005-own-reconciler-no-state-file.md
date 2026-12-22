# Our own reconciler, with no state file

The tool reads the live accounts every run, compares them with the droplet files and plans the difference. It recognises its own objects by a `managed-by:` marker instead of keeping a state file, and it grew from the earlier sync Worker's code and tests rather than being rewritten in Terraform.

## Considered Options

- Terraform with remote state: rejected, because hundreds of existing objects would need importing and the state file becomes another secret to guard.

## Consequences

Objects that can't carry a marker need another ownership rule (see ADR-0010 for tunnel routes).
