"""Run one pinned guard within the outer Codex deadline, withholding partial output."""

import os
import signal
import subprocess
import sys


def main() -> int:
    proc = subprocess.Popen(sys.argv[1:], start_new_session=True, stdout=subprocess.PIPE)
    try:
        output, _ = proc.communicate(timeout=15)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()
        return 2
    if proc.returncode:
        return 2
    sys.stdout.buffer.write(output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
