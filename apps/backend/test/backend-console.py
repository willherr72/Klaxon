"""Run one Convex backend in a private hidden console. EOF requests a clean stop."""
import ctypes
import json
import os
import subprocess
import sys


def main():
    command = json.loads(sys.stdin.readline())
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startup.wShowWindow = subprocess.SW_HIDE
    with subprocess.Popen(command, creationflags=subprocess.CREATE_NEW_CONSOLE,
                          startupinfo=startup, stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as backend:
        try:
            print(backend.pid, flush=True)
            sys.stdin.read()
            # The console is initialized asynchronously. The caller waits for both
            # backend listeners before closing stdin to request shutdown.
            kernel = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel.FreeConsole()
            if not kernel.AttachConsole(backend.pid):
                raise OSError("Could not attach to the private backend console")
            # Ignore Ctrl+C in this controller only, after the backend was spawned.
            if not kernel.SetConsoleCtrlHandler(None, True):
                raise OSError("Could not set controller signal handling")
            if backend.poll() is not None or not kernel.GenerateConsoleCtrlEvent(0, 0):
                raise OSError("Could not signal the running backend")
            return backend.wait(timeout=30)
        finally:
            if backend.poll() is None:
                # A timeout or startup failure must fail the test and release its children.
                subprocess.run([os.path.join(os.environ["SystemRoot"], "System32", "taskkill.exe"),
                                "/PID", str(backend.pid), "/T", "/F"], stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=10, check=True)


if __name__ == "__main__":
    sys.exit(main())
