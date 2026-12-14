"""Sample a local verification process and its descendants until stdin closes."""

import json
import sys
import threading

import psutil


def measure(pid):
    root = psutil.Process(pid)
    stopped = threading.Event()
    threading.Thread(target=lambda: (sys.stdin.buffer.read(), stopped.set()), daemon=True).start()
    peak = 0
    cpu = {}
    starting_cpu = {}
    samples = 0
    while not stopped.is_set():
        try:
            processes = [root, *root.children(recursive=True)]
        except psutil.NoSuchProcess:
            break
        rss = 0
        for process in processes:
            try:
                with process.oneshot():
                    rss += process.memory_info().rss
                    used = process.cpu_times()
                    cpu[(process.pid, process.create_time())] = used.user + used.system
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue
        if samples == 0:
            starting_cpu = cpu.copy()
            print("ready", flush=True)
        peak = max(peak, rss)
        samples += 1
        stopped.wait(0.025)
    used = sum(seconds - starting_cpu.get(process, 0) for process, seconds in cpu.items())
    print(json.dumps({"peakTreeMiB": peak / 1048576, "treeCpuMs": 1000 * used, "samples": samples}))


if __name__ == "__main__":
    measure(int(sys.argv[1]))
