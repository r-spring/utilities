#!/usr/bin/env python
# -*- coding: utf-8 -*-
#
# Decompile every function in the current Ghidra program and write the C
# output to the path given as the first script argument.
#
# Streams progress to stderr as `#DECOMPILE-PROGRESS,<idx>,<total>,<funcname>`
# lines. The extension parses those for the progress bar.
#
# Credits to https://reverseengineering.stackexchange.com/questions/21207 for
# the original DecompInterface walkthrough; this version is heavily reworked
# from the script that ships with tintinweb/vscode-decompiler (also MIT).
#
# Runs in both Ghidra's Jython (10.x) and PyGhidra (11.3+) CPython.
import sys

from ghidra.app.decompiler import DecompInterface
from ghidra.util.task import ConsoleTaskMonitor


class Unbuffered(object):
    def __init__(self, stream):
        self._stream = stream

    def write(self, data):
        self._stream.write(data)
        self._stream.flush()

    def writelines(self, lines):
        self._stream.writelines(lines)
        self._stream.flush()

    def __getattr__(self, attr):
        return getattr(self._stream, attr)


sys.stderr = Unbuffered(sys.stderr)


def main():
    argv = getScriptArgs()  # noqa: F821 — provided by Ghidra
    if not argv:
        sys.stderr.write("ERROR: output path argument missing\n")
        return 1

    out_path = str(argv[0])
    program = currentProgram  # noqa: F821 — provided by Ghidra
    iface = DecompInterface()
    iface.openProgram(program)

    functions = list(program.getFunctionManager().getFunctions(True))
    total = len(functions)
    monitor = ConsoleTaskMonitor()

    with open(out_path, "w") as f:
        for idx, fn in enumerate(functions, 1):
            sys.stderr.write(
                "#DECOMPILE-PROGRESS,%d,%d,%s\n" % (idx, total, fn.getName()),
            )
            f.write("/* ---- Function: %s @ %s ---- */\n" % (fn.getName(), fn.getEntryPoint()))
            try:
                result = iface.decompileFunction(fn, 0, monitor)
                f.write(str(result.getDecompiledFunction().getC()))
            except Exception as exc:  # noqa: BLE001
                f.write("/* decompile error: %r */\n" % exc)
            f.write("\n")

    sys.stderr.write("#DECOMPILE-STATUS,ok\n")
    return 0


if __name__ == "__main__":
    sys.exit(main() or 0)
