"""Check the installed GTK/WebKit entry point using an empty desktop session."""
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pyatspi


def controls(node):
    yield node.getRoleName(), node.name
    for child in node:
        if child:
            yield from controls(child)


def check_frameless():
    # Xvfb has no window manager. Verify GTK asks for zero decorations even there.
    hints = subprocess.check_output(["xprop", "-name", "Klaxon Planner", "_MOTIF_WM_HINTS"], text=True)
    values = [int(part, 0) for part in hints.partition("=")[2].split(",") if part.strip()]
    if len(values) < 3 or not (values[0] & 2) or values[2] != 0:
        raise RuntimeError(f"Expected a frameless Planner window, got {hints}")


def inspect(executable):
    env = dict(os.environ, APPIMAGE_EXTRACT_AND_RUN="1")
    proc = subprocess.Popen([executable, "--background"], env=env, start_new_session=True)
    try:
        # Wait for single-instance registration before activating the hidden window.
        until = time.monotonic() + 45
        while time.monotonic() < until:
            if proc.poll() is not None:
                raise RuntimeError(f"Unexpected early exit {proc.returncode}")
            names = subprocess.check_output(["gdbus", "call", "--session", "--dest", "org.freedesktop.DBus",
                                             "--object-path", "/org/freedesktop/DBus", "--method",
                                             "org.freedesktop.DBus.ListNames"], text=True)
            if "com.klaxon.planner.SingleInstance" in names:
                break
            time.sleep(0.2)
        else:
            raise RuntimeError("No Planner instance on the test bus")
        subprocess.run([executable, "--quick-capture"], env=env, check=True, timeout=30)
        until = time.monotonic() + 30
        while time.monotonic() < until:
            try:
                tree = list(controls(pyatspi.Registry.getDesktop(0)))
            except RuntimeError:
                tree = []
            if (proc.poll() is None and tree.count(("frame", "Klaxon Planner")) == 1
                    and ("heading", "Sign in") in tree and ("entry", "Username") in tree
                    and ("password text", "Password") in tree):
                check_frameless()
                if {"Minimize", "Maximize", "Close"}.issubset(name for _, name in tree):
                    print(f"Verified frameless sign-in, window controls and single-instance launch for {executable}")
                    return
            time.sleep(0.25)
        raise RuntimeError(f"Expected one usable sign-in window, got {tree}")
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(timeout=10)


if __name__ == "__main__":
    if not os.environ.get("KLAXON_TEST_HOME") or Path.home() != Path(os.environ["KLAXON_TEST_HOME"]):
        raise RuntimeError("Run through linux-owner.sh with a disposable profile")
    inspect(sys.argv[1])
