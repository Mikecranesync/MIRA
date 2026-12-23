# Charlie Standardization Runbook

**Node:** Charlie  
**Canonical node reference:** `wiki/nodes/charlie.md`  
**Role overlay:** compute / KB / batch-processing node with constrained memory headroom

Read `docs/agent-standard/FLEET_STANDARD.md` first.

## Desired state

Charlie must execute FactoryLM software tasks under the same contracts and rules as Bravo/Alpha. Its KB, OCR/vision, Ollama, or batch capabilities are node overlays only.

## Audit first

Record:

- repo path, HEAD, branch/worktrees
- active Claude/Codex/fleet sessions and owners
- Git/GitHub auth
- Claude/Codex availability
- Node/Python/runtime availability
- Colima/Docker status only as needed
- CodeGraph preflight
- Obsidian/wiki access
- memory/disk headroom
- current machine-specific tools/capabilities

## Codex hooks fail with `Too many open files`

On macOS, `EMFILE` (error 24) means a process ran out of file descriptors.
`ENFILE` (error 23) means the system-wide file table ran out. Pipes and sockets
count toward the process limit. A hook and a trivial shell command can both fail
before launch when they share an app server that has reached its limit.

From a separate Terminal, capture the counts while the failure is happening.
This lists process names and counts without listing the files they opened.

```sh
lsof -nP -u "$(id -un)" -Fpcf |
  awk '/^p/ {pid=substr($0,2)}
       /^c/ {name[pid]=substr($0,2)}
       /^f[0-9]+$/ {count[pid]++}
       END {for (pid in count) printf "%7d %7d %s\n", count[pid], pid, name[pid]}' |
  sort -nr | head -15
sysctl kern.num_files kern.maxfiles
```

- Use `ps -p <pid> -o pid,ppid,comm` to trace a process to its parent. Use
  `lsof -nP -a -p <pid> -Fft` to inspect descriptor types for the app server.
- Check `~/.codex/app-server-control/app-server.log` for errors at the time of
  the report. In a recovered Codex shell, `ulimit -Sn` shows the shell's
  inherited soft limit. A separate Terminal's `ulimit` applies to that shell
  and its descendants.
- On December 12, 2026, CHARLIE's Codex app server logged hook and shell failures
  and later held 235–238 descriptors. Its shell inherited a limit of 256.
  Of those descriptors, 164 were pipes connected to 55 child processes. The
  machine still had system-wide capacity. Helper lifetimes remained unverified.
- The same incident had three CodeGraph 0.9.5 workers under Antigravity and its
  CLI, each holding nearly 10,000 MIRA files open. Check these workers separately
  from the Codex app server. The macOS watcher fix shipped in
  [CodeGraph 1.0.0](https://github.com/colbymchenry/codegraph/issues/731).

Coordinate any restart with the affected session owners. After recovery, verify
a hook, a shell command, and descriptor headroom on the app server PID. A single
successful command can occur between failures.

## Safe convergence actions

- align provider adapters with canonical Git rules
- verify the CodeGraph path and repair its local index only through the repository's documented procedure
- verify Obsidian/wiki access
- add missing ordinary developer tooling only when version/installation method is canonical or explicitly approved
- document legitimate Charlie-only resource constraints

## Preserve

- resource guardrails
- local KB/batch/Ollama capabilities
- active sessions/worktrees
- hardware-specific roles

Standardization does not justify starting a second heavy model lane or background batch job.

## Charlie-specific stop conditions

Stop before:

- starting resource-heavy model/OCR workloads simply for parity
- changing Colima/runtime configuration used by active services
- killing sessions to free RAM
- deleting local indexes/caches outside the documented repair procedure
- moving product workloads between nodes
- merge/deploy actions

## PASS evidence

Include resource headroom and explicitly classify each difference as:

- `UNIVERSAL DRIFT` — should be fixed centrally
- `NODE OVERLAY` — valid Charlie-specific difference
- `BLOCKER` — prevents intended role
