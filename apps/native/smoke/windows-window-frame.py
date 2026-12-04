"""Drive the packaged Klaxon Planner window with the mouse to check that it works without a title bar.

The Planner window has no Windows title bar: the page marks a strip to drag the window by and draws minimize,
maximize and close itself. A browser test covers the layout; only the real window shows whether Windows treats that
strip as a title bar. Run this on a disposable Windows desktop session. It launches the given executable at its
sign-in screen, never signs in, and stops the process when it is done.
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
    "GetClientRect": [wt.HWND, ctypes.POINTER(wt.RECT)], "GetWindowRect": [wt.HWND, ctypes.POINTER(wt.RECT)],
    "ClientToScreen": [wt.HWND, ctypes.POINTER(wt.POINT)], "GetWindowThreadProcessId": [wt.HWND, ctypes.POINTER(wt.DWORD)],
    "GetWindowTextW": [wt.HWND, wt.LPWSTR, ctypes.c_int], "IsWindowVisible": [wt.HWND], "IsZoomed": [wt.HWND],
    "IsIconic": [wt.HWND], "SetForegroundWindow": [wt.HWND], "ShowWindow": [wt.HWND, ctypes.c_int],
    "SetWindowPos": [wt.HWND, wt.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.UINT],
}.items():
    getattr(user32, name).argtypes = arguments
SW_RESTORE, SWP_NOZORDER, SPI_GETWORKAREA = 9, 0x0004, 0x0030
MOVE, LEFTDOWN, LEFTUP, ABSOLUTE = 0x0001, 0x0002, 0x0004, 0x8000
# The window buttons are 46px wide and sit at the top right; the strip is the top 32px of the sign-in screen.
CLOSE, MAXIMIZE, MINIMIZE, STRIP_Y = 23, 69, 115, 16


def rect_of(call, hwnd):
    rect = wt.RECT()
    if not call(hwnd, ctypes.byref(rect)):
        raise ctypes.WinError(ctypes.get_last_error())
    return rect


def client_box(hwnd):
    """The page's area in screen coordinates: left, top, right, bottom."""
    rect = rect_of(user32.GetClientRect, hwnd)
    origin = wt.POINT(0, 0)
    user32.ClientToScreen(hwnd, ctypes.byref(origin))
    return origin.x, origin.y, origin.x + rect.right, origin.y + rect.bottom


def window_box(hwnd):
    rect = rect_of(user32.GetWindowRect, hwnd)
    return rect.left, rect.top, rect.right, rect.bottom


def pointer(x, y, flags=0):
    width, height = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
    user32.mouse_event(MOVE | ABSOLUTE | flags, int(x * 65535 / (width - 1)), int(y * 65535 / (height - 1)), 0, 0)
    time.sleep(0.05)


def click(x, y, times=1):
    pointer(x, y)
    for _ in range(times):
        pointer(x, y, LEFTDOWN)
        pointer(x, y, LEFTUP)
    time.sleep(0.2)


def drag(start, end, steps=12):
    pointer(*start)
    pointer(*start, LEFTDOWN)
    for step in range(1, steps + 1):
        pointer(start[0] + (end[0] - start[0]) * step / steps, start[1] + (end[1] - start[1]) * step / steps)
    pointer(*end, LEFTUP)
    time.sleep(0.5)


def wait_for(condition, seconds=6.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if condition():
            return True
        time.sleep(0.1)
    return bool(condition())


def find_window(pid, title, seconds=90):
    found = []

    @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    def visit(hwnd, _):
        owner = wt.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        text = ctypes.create_unicode_buffer(256)
        user32.GetWindowTextW(hwnd, text, 256)
        if owner.value == pid and text.value == title and user32.IsWindowVisible(hwnd):
            found.append(hwnd)
        return True

    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline and not found:
        user32.EnumWindows(visit, 0)
        time.sleep(0.25)
    if not found:
        raise RuntimeError(f"No visible {title!r} window appeared")
    return found[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True, help="the packaged klaxon-planner.exe")
    parser.add_argument("--title", default="Klaxon Planner")
    parser.add_argument("--out", type=Path, required=True, help="a directory for the screenshots and the report")
    options = parser.parse_args()
    from PIL import ImageGrab  # Installed only where this runs.

    user32.SetProcessDPIAware()
    options.out.mkdir(parents=True, exist_ok=True)
    results, failures = {}, []

    def shot(name):
        ImageGrab.grab().save(options.out / f"{name}.png")

    def check(name, passed, detail=None):
        results[name] = {"passed": bool(passed), **({"detail": detail} if detail is not None else {})}
        if not passed:
            failures.append(name)
        print(("ok   " if passed else "FAIL ") + name + (f" {detail}" if detail is not None else ""), flush=True)

    process = subprocess.Popen([str(options.exe.resolve(strict=True))])
    try:
        hwnd = find_window(process.pid, options.title)
        results["screen"] = [user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)]
        results["openedAt"] = window_box(hwnd)
        screen = results["screen"]
        left, top, right, bottom = results["openedAt"]
        # The window's rectangle includes an invisible 8px border for resizing on its left, right and bottom.
        check("opens inside the screen", left >= -16 and top >= -16 and right <= screen[0] + 16 and bottom <= screen[1] + 16,
              results["openedAt"])
        # A known place and size, with room to move and grow inside the 1024x768 desktop of a hosted runner.
        user32.SetWindowPos(hwnd, None, 40, 40, 780, 540, SWP_NOZORDER)
        user32.SetForegroundWindow(hwnd)
        time.sleep(1)
        window, client = window_box(hwnd), client_box(hwnd)
        check("the page fills the window: no title bar",
              (window[3] - window[1]) - (client[3] - client[1]) <= 8 and client[1] - window[1] <= 4, {"window": window, "client": client})

        # The page may still be loading; the first click that maximizes the window shows its buttons are up.
        def maximize_button():
            box = client_box(hwnd)
            return box[2] - MAXIMIZE, box[1] + STRIP_Y

        maximized = False
        for _ in range(12):
            click(*maximize_button())
            if wait_for(lambda: user32.IsZoomed(hwnd), 3):
                maximized = True
                break
            time.sleep(3)
        shot("1-maximized")
        check("the maximize button maximizes", maximized)
        work = wt.RECT()
        user32.SystemParametersInfoW(SPI_GETWORKAREA, 0, ctypes.byref(work), 0)
        box = window_box(hwnd)
        check("maximized, the window keeps to the work area and leaves the taskbar",
              box[3] <= work.bottom + 16 and box[2] <= work.right + 16, {"window": box, "work": [work.left, work.top, work.right, work.bottom]})
        click(*maximize_button())
        check("the same button restores", wait_for(lambda: not user32.IsZoomed(hwnd)))
        shot("2-restored")

        before = window_box(hwnd)
        box = client_box(hwnd)
        start = (box[0] + 300, box[1] + STRIP_Y)
        drag(start, (start[0] + 90, start[1] + 70))
        after = window_box(hwnd)
        moved = (after[0] - before[0], after[1] - before[1])
        check("dragging the strip moves the window", abs(moved[0] - 90) <= 12 and abs(moved[1] - 70) <= 12, moved)
        check("dragging does not resize it", (after[2] - after[0], after[3] - after[1]) == (before[2] - before[0], before[3] - before[1]))
        shot("3-moved")

        box = client_box(hwnd)
        strip = (box[0] + 300, box[1] + STRIP_Y)
        click(*strip, times=2)
        check("a double click on the strip maximizes", wait_for(lambda: user32.IsZoomed(hwnd)))
        box = client_box(hwnd)
        click(box[0] + 300, box[1] + STRIP_Y, times=2)
        check("and another restores", wait_for(lambda: not user32.IsZoomed(hwnd)))

        before = window_box(hwnd)
        corner = (before[2] - 2, before[3] - 2)
        drag(corner, (corner[0] + 50, corner[1] + 40))
        after = window_box(hwnd)
        grown = (after[2] - after[0] - (before[2] - before[0]), after[3] - after[1] - (before[3] - before[1]))
        check("dragging the bottom right corner resizes", abs(grown[0] - 50) <= 12 and abs(grown[1] - 40) <= 12, grown)
        shot("4-resized")

        box = client_box(hwnd)
        click(box[2] - MINIMIZE, box[1] + STRIP_Y)
        check("the minimize button minimizes", wait_for(lambda: user32.IsIconic(hwnd)))
        user32.ShowWindow(hwnd, SW_RESTORE)
        user32.SetForegroundWindow(hwnd)
        check("the window comes back", wait_for(lambda: not user32.IsIconic(hwnd)))
        time.sleep(1)

        box = client_box(hwnd)
        click(box[2] - CLOSE, box[1] + STRIP_Y)
        check("the close button hides the window to the tray", wait_for(lambda: not user32.IsWindowVisible(hwnd)))
        time.sleep(1)
        check("and leaves Klaxon running", process.poll() is None)
        shot("5-closed")
    except Exception as error:  # The report and the screenshot matter most when something went wrong.
        check("ran to the end", False, repr(error))
        shot("error")
    finally:
        process.kill()
        (options.out / "report.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    if failures:
        sys.exit("Failed: " + "; ".join(failures))
    print(f"Passed {len(results) - 2} window frame checks")


if __name__ == "__main__":
    main()
