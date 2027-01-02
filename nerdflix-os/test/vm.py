#!/usr/bin/env python3
"""Steers the emulator that boot.sh started, from its work folder.
  vm.py sh 'COMMAND'     run as root inside     vm.py snap NAME.png     picture of the screen
  vm.py tap X Y          touch, 0 to 1          vm.py do 'COMMAND'      QEMU monitor command
"""
import json, re, socket, sys, time


def connect(name):
    s = socket.socket(socket.AF_UNIX)
    s.connect(name)
    s.settimeout(0.5)
    return s


def until(s, pattern, limit):
    text, end = "", time.time() + limit
    while time.time() < end and not re.search(pattern, text):
        try:
            text += s.recv(65536).decode(errors="replace")
        except socket.timeout:
            pass
    return text


def qmp(*commands):
    s = connect("qmp")
    until(s, "QMP", 5)
    for command in [{"execute": "qmp_capabilities"}, *commands]:
        s.sendall(json.dumps(command).encode() + b"\n")
        reply = until(s, r'"(return|error)"', 20)
        if '"error"' in reply:
            sys.exit(reply)


def touch(kind, x=None, y=None):
    events = [{"type": "mtt", "data": {"type": kind, "slot": 0, "tracking-id": -1 if kind == "end" else 1, "axis": "x", "value": 0}}]
    if x is not None:
        events += [{"type": "mtt", "data": {"type": "data", "slot": 0, "tracking-id": 1, "axis": a, "value": int(v * 32767)}} for a, v in (("x", x), ("y", y))]
    events.append({"type": "btn", "data": {"down": kind == "begin", "button": "touch"}})
    return {"execute": "input-send-event", "arguments": {"events": events}}


what, args = sys.argv[1], sys.argv[2:]
if what == "sh":
    s = connect("serial")
    s.sendall(b"\n")
    until(s, r"# $", 20)
    s.sendall((args[0] + '; printf "\\nE""ND %d\\n" $?\n').encode())
    out = until(s, r"\nEND \d+", float(args[1]) if len(args) > 1 else 50)
    lines = re.sub(r"\x1b\[[?0-9;]*[a-zA-Z]", "", out).replace("\r", "").split("\n")
    end = next((i for i, line in enumerate(lines) if line.startswith("END ")), None)
    print("\n".join(lines[1:end]).rstrip("\n"))
    sys.exit("no answer in time" if end is None else int(lines[end].split()[1]))
elif what == "tap":
    x, y = map(float, args)
    qmp(touch("begin", x, y))
    time.sleep(0.1)
    qmp(touch("end"))
elif what == "snap":
    import os
    qmp({"execute": "screendump", "arguments": {"filename": os.path.abspath(args[0]), "format": "png"}})
elif what == "do":
    qmp({"execute": "human-monitor-command", "arguments": {"command-line": args[0]}})
else:
    sys.exit(__doc__)
