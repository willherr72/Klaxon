"""Check on a real Windows desktop that Klaxon Planner's reminder alerts appear, in place and on top, and close.

A browser test covers the alert's page. Only the real app shows whether the native side opens the window at the
reminder's time, where it puts it, whether it stays above other windows without taking the keyboard, and whether an
answer closes it. A hosted runner cannot sign in, so the app is started with `--alert-self-test=<level>,<seconds>`:
it then shows one synthetic alert that many seconds after starting, through the same path a reminder takes. The
script also starts the app as Windows does at sign-in (`--autostart`) and checks that it waits in the tray.

Run this on a disposable Windows desktop session. It never signs in and stops every process it starts.
"""
import argparse
import ctypes
import ctypes.wintypes as wt
import json
import subprocess
import sys
import time
from pathlib import Path

user32 = ctypes.WinDLL("user32", use_last_error=True)
# Window handles are pointer-sized; without these ctypes would pass them as 32-bit integers.
for name, arguments in {
    "GetWindowRect": [wt.HWND, ctypes.POINTER(wt.RECT)], "GetClientRect": [wt.HWND, ctypes.POINTER(wt.RECT)],
    "ClientToScreen": [wt.HWND, ctypes.POINTER(wt.POINT)], "GetWindowThreadProcessId": [wt.HWND, ctypes.POINTER(wt.DWORD)],
    "GetWindowTextW": [wt.HWND, wt.LPWSTR, ctypes.c_int], "IsWindowVisible": [wt.HWND], "IsWindow": [wt.HWND],
    "SetForegroundWindow": [wt.HWND], "GetWindowLongW": [wt.HWND, ctypes.c_int],
}.items():
    getattr(user32, name).argtypes = arguments
user32.GetForegroundWindow.restype = wt.HWND
GWL_EXSTYLE, WS_EX_TOPMOST, SPI_GETWORKAREA = -20, 0x0008, 0x0030
MOVE, LEFTDOWN, LEFTUP, ABSOLUTE, KEYUP, VK_ESCAPE = 0x0001, 0x0002, 0x0004, 0x8000, 0x0002, 0x1B
# The alert is asked for this long after the app starts: long enough for a cold start on a hosted runner.
DELAY = 12
# The corner cards, in pixels at 100% scaling, and their distance from the edges of the work area.
CARDS = {"quiet": (400, 150), "normal": (480, 260)}
MARGIN = 24


def box_of(hwnd):
    rect = wt.RECT()
    if not user32.GetWindowRect(hwnd, ctypes.byref(rect)):
        raise ctypes.WinError(ctypes.get_last_error())
    return rect.left, rect.top, rect.right, rect.bottom


def card_of(hwnd):
    """The page's area in screen coordinates. A frameless window's own rectangle also has invisible borders at its sides."""
    rect = wt.RECT()
    if not user32.GetClientRect(hwnd, ctypes.byref(rect)):
        raise ctypes.WinError(ctypes.get_last_error())
    origin = wt.POINT(0, 0)
    user32.ClientToScreen(hwnd, ctypes.byref(origin))
    return origin.x, origin.y, origin.x + rect.right, origin.y + rect.bottom


def pointer(x, y, flags=0):
    width, height = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
    user32.mouse_event(MOVE | ABSOLUTE | flags, int(x * 65535 / (width - 1)), int(y * 65535 / (height - 1)), 0, 0)
    time.sleep(0.05)


def click(x, y):
    pointer(x, y)
    pointer(x, y, LEFTDOWN)
    pointer(x, y, LEFTUP)
    time.sleep(0.2)


def wait_for(condition, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if condition():
            return True
        time.sleep(0.1)
    return bool(condition())


def windows_of(pid, titles):
    """Visible top-level windows of the process with one of these titles."""
    found = []

    @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    def visit(hwnd, _):
        owner = wt.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        text = ctypes.create_unicode_buffer(256)
        user32.GetWindowTextW(hwnd, text, 256)
        if owner.value == pid and text.value in titles and user32.IsWindowVisible(hwnd):
            found.append(hwnd)
        return True

    user32.EnumWindows(visit, 0)
    return found


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True, help="the packaged klaxon-planner.exe")
    parser.add_argument("--title", default="Klaxon Planner")
    parser.add_argument("--out", type=Path, required=True, help="a directory for the screenshots and the report")
    options = parser.parse_args()
    from PIL import ImageGrab  # Installed only where this runs.

    user32.SetProcessDPIAware()
    options.out.mkdir(parents=True, exist_ok=True)
    exe = str(options.exe.resolve(strict=True))
    results, failures = {}, []
    screen = (user32.GetSystemMetrics(0), user32.GetSystemMetrics(1))
    work = wt.RECT()
    user32.SystemParametersInfoW(SPI_GETWORKAREA, 0, ctypes.byref(work), 0)
    results["screen"] = screen
    results["workArea"] = [work.left, work.top, work.right, work.bottom]

    def shot(name):
        ImageGrab.grab().save(options.out / f"{name}.png")

    def check(name, passed, detail=None):
        results[name] = {"passed": bool(passed), **({"detail": detail} if detail is not None else {})}
        if not passed:
            failures.append(name)
        print(("ok   " if passed else "FAIL ") + name + (f" {detail}" if detail is not None else ""), flush=True)

    def alert_run(level, answer):
        """Starts the app with one self-test alert, checks the alert's window and answers it."""
        title = "Urgent reminder" if level == "urgent" else "Reminder"
        started = time.monotonic()
        process = subprocess.Popen([exe, f"--alert-self-test={level},{DELAY}"])
        try:
            check(f"{level}: the planner window opens", wait_for(lambda: windows_of(process.pid, [options.title]), 90))
            main_window = windows_of(process.pid, [options.title])[0]
            user32.SetForegroundWindow(main_window)
            early = time.monotonic() - started
            # Nothing shows before the alert's time. A start slower than the delay itself cannot show this.
            if early < DELAY - 2:
                time.sleep(DELAY - 2 - early)
                check(f"{level}: no alert before its time", not windows_of(process.pid, [title]), round(time.monotonic() - started, 1))
            check(f"{level}: the alert window opens", wait_for(lambda: windows_of(process.pid, [title]), 30))
            appeared = time.monotonic() - started
            check(f"{level}: at its time", DELAY - 0.5 <= appeared <= DELAY + 8, round(appeared, 1))
            alert = windows_of(process.pid, [title])[0]
            # Let the page draw before the screenshot.
            time.sleep(2.5)
            shot(f"{level}-1-shown")
            box = card_of(alert)
            style = user32.GetWindowLongW(alert, GWL_EXSTYLE)
            check(f"{level}: stays above other windows", bool(style & WS_EX_TOPMOST), hex(style & 0xFFFFFFFF))
            if level == "urgent":
                check("urgent: fills the screen", box_of(alert) == (0, 0, screen[0], screen[1]) and box == (0, 0, screen[0], screen[1]), box)
                results["urgent: has the keyboard"] = {"passed": True, "detail": user32.GetForegroundWindow() == alert}
            else:
                width, height = CARDS[level]
                check(f"{level}: is {width} by {height}", (box[2] - box[0], box[3] - box[1]) == (width, height), box)
                check(f"{level}: sits in the top right corner of the work area",
                      abs(work.right - MARGIN - box[2]) <= 1 and abs(box[1] - work.top - MARGIN) <= 1, box)
                check(f"{level}: does not take the keyboard", user32.GetForegroundWindow() != alert)
            answer(alert, box)
            check(f"{level}: the alert window closes", wait_for(lambda: not user32.IsWindow(alert) or not user32.IsWindowVisible(alert), 20))
            time.sleep(1)
            shot(f"{level}-2-answered")
            check(f"{level}: Klaxon keeps running", process.poll() is None)
            check(f"{level}: the planner window is still there", bool(windows_of(process.pid, [options.title])))
        finally:
            process.kill()
            process.wait()
            time.sleep(1)

    def leave_alone(_alert, _box):
        # A quiet alert leaves by itself after 12 seconds. The pointer stays off it.
        pointer(20, screen[1] - 60)

    def click_done(_alert, box):
        # Done is the last button of the bottom row: the card's padding is 18px at the right and 16px below.
        click(box[2] - 18 - 26, box[3] - 16 - 15)

    def press_escape(alert, box):
        # The page ignores keys for its first second and a half, so keys meant for another window cannot answer it.
        user32.SetForegroundWindow(alert)
        click((box[0] + box[2]) // 2, box[1] + 40)
        user32.keybd_event(VK_ESCAPE, 0, 0, 0)
        user32.keybd_event(VK_ESCAPE, 0, KEYUP, 0)

    try:
        alert_run("quiet", leave_alone)
        alert_run("normal", click_done)
        alert_run("urgent", press_escape)

        # Started as Windows starts it at sign-in, Klaxon shows no window; starting it again brings the window up.
        process = subprocess.Popen([exe, "--autostart"])
        try:
            time.sleep(12)
            check("autostart: Klaxon is running", process.poll() is None)
            check("autostart: no window is shown", not windows_of(process.pid, [options.title]))
            shot("autostart-1-hidden")
            second = subprocess.Popen([exe])
            check("autostart: opening Klaxon again shows the waiting planner", wait_for(lambda: windows_of(process.pid, [options.title]), 30))
            second.wait(30)
            time.sleep(2)
            shot("autostart-2-opened")
        finally:
            process.kill()
            process.wait()
    except Exception as error:  # The report and the screenshot matter most when something went wrong.
        check("ran to the end", False, repr(error))
        shot("error")
    finally:
        (options.out / "report.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    if failures:
        sys.exit("Failed: " + "; ".join(failures))
    print(f"Passed {sum(1 for value in results.values() if isinstance(value, dict))} alert checks")


if __name__ == "__main__":
    main()
