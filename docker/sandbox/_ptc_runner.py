import io
import json
import os
import runpy
import sys


class _FramedStdout(io.TextIOBase):
    def __init__(self, real_out: io.TextIOBase, nonce: str) -> None:
        self._real = real_out
        self._nonce = nonce
        self._buf = ""

    def write(self, s: str) -> int:
        if not s:
            return 0
        self._buf += s
        while "\n" in self._buf:
            line, self._buf = self._buf.split("\n", 1)
            self._emit(line + "\n")
        return len(s)

    def flush(self) -> None:
        if self._buf:
            self._emit(self._buf)
            self._buf = ""
        self._real.flush()

    def _emit(self, chunk: str) -> None:
        self._real.write(f"@PTC_OUT:{self._nonce}:{json.dumps(chunk, ensure_ascii=False)}\n")
        self._real.flush()


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit("Usage: _ptc_runner.py <script_path>")
    nonce = os.environ["PTC_IPC_NONCE"]
    framed = _FramedStdout(sys.__stdout__, nonce)
    sys.stdout = framed
    try:
        runpy.run_path(sys.argv[1], run_name="__main__")
    finally:
        framed.flush()


if __name__ == "__main__":
    main()
