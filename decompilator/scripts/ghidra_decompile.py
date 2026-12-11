# -*- coding: utf-8 -*-
#
# Decompile every function in the current Ghidra program into one C file.
#
# Arguments (after the script name on the analyzeHeadless command line):
#   1. output path
#   2. per-function timeout in seconds (optional, default 60)
#
# Progress goes to stdout and stderr as
#   #DECOMPILE-PROGRESS,<index>,<total>,<function name>
# and a final
#   #DECOMPILE-STATUS,ok,<total>,<failed>
# The output file is UTF-8 and ends with a list of functions that failed or timed out.
#
# Runs under both Ghidra's Jython (Python 2.7) and PyGhidra (CPython 3).
# Reworked from the script in tintinweb/vscode-decompiler (MIT).

import io
import sys

from ghidra.app.decompiler import DecompInterface

try:
    text_type = unicode  # noqa: F821  (Jython / Python 2)
except NameError:
    text_type = str


def to_text(value):
    """Java strings and Python strings both become unicode text."""
    if value is None:
        return u""
    if isinstance(value, text_type):
        return value
    try:
        return text_type(value)
    except Exception:  # noqa: BLE001
        return text_type(repr(value))


def ascii_safe(value):
    """For progress lines on a console whose encoding is unknown."""
    try:
        return to_text(value).encode("ascii", "backslashreplace").decode("ascii")
    except Exception:  # noqa: BLE001
        return "?"


def emit(line):
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.write(line + "\n")
            stream.flush()
        except Exception:  # noqa: BLE001
            pass


def comment_safe(value):
    return to_text(value).replace(u"*/", u"* /")


def main():
    args = list(getScriptArgs())  # noqa: F821  (provided by Ghidra)
    if not args:
        emit("#DECOMPILE-ERROR,output path argument missing")
        return
    out_path = to_text(args[0])
    timeout = 60
    if len(args) > 1:
        try:
            timeout = max(1, int(to_text(args[1])))
        except ValueError:
            pass

    program = currentProgram  # noqa: F821  (provided by Ghidra)
    task_monitor = globals().get("monitor")
    if task_monitor is None:
        from ghidra.util.task import ConsoleTaskMonitor

        task_monitor = ConsoleTaskMonitor()

    iface = DecompInterface()
    iface.openProgram(program)
    functions = list(program.getFunctionManager().getFunctions(True))
    total = len(functions)
    failed = []

    out = io.open(out_path, "w", encoding="utf-8", newline="\n")
    try:
        out.write(u"/* Ghidra decompilation of %s (%s), %d functions */\n\n" % (
            comment_safe(program.getName()),
            comment_safe(program.getLanguageID()),
            total,
        ))
        for idx, fn in enumerate(functions, 1):
            if task_monitor.isCancelled():
                failed.append((to_text(fn.getName()), to_text(fn.getEntryPoint()), u"cancelled"))
                break
            name = to_text(fn.getName())
            entry = to_text(fn.getEntryPoint())
            emit("#DECOMPILE-PROGRESS,%d,%d,%s" % (idx, total, ascii_safe(name)))
            out.write(u"/* ---- Function: %s @ %s ---- */\n" % (comment_safe(name), entry))
            try:
                result = iface.decompileFunction(fn, timeout, task_monitor)
                decompiled = result.getDecompiledFunction() if result is not None else None
                if result is not None and result.decompileCompleted() and decompiled is not None:
                    out.write(to_text(decompiled.getC()))
                else:
                    reason = to_text(result.getErrorMessage()) if result is not None else u"no result"
                    if not reason.strip():
                        reason = u"timed out after %d s" % timeout if result is not None and result.isTimedOut() else u"failed"
                    reason = u" ".join(reason.split())
                    failed.append((name, entry, reason))
                    out.write(u"/* decompile failed: %s */\n" % comment_safe(reason))
            except Exception as exc:  # noqa: BLE001
                reason = u" ".join(to_text(exc).split()) or u"error"
                failed.append((name, entry, reason))
                out.write(u"/* decompile error: %s */\n" % comment_safe(reason))
            out.write(u"\n")

        if failed:
            out.write(u"\n/* Decompilator: %d of %d functions failed or timed out:\n" % (len(failed), total))
            for name, entry, reason in failed:
                out.write(u" *   %s @ %s: %s\n" % (comment_safe(name), entry, comment_safe(reason)))
            out.write(u" */\n")
    finally:
        out.close()
        iface.dispose()

    emit("#DECOMPILE-STATUS,ok,%d,%d" % (total, len(failed)))


main()
