// Decompilator-RS: false non-returning function detector and repair script.
//
// Ghidra's Non-Returning Functions analyzer occasionally marks ordinary functions as
// no-return (e.g. due to tail-calls into error handlers or indirect jumps), which causes
// Ghidra to truncate disassembly and decompilation at every call site.
//
// This script inspects every internal function currently marked no-return. Skipping known
// true non-returning libc/runtime symbols, it clears the bogus no-return flag when:
//   1. The function body contains an explicit return instruction (FlowType.TERMINATOR
//      that is not a trap/halt), OR
//   2. A call site to this function has valid disassembled fallthrough code immediately
//      following the call instruction inside the same caller function.
//
// Usage (headless):
//   analyzeHeadless <projectDir> <projectName> -process <program> \
//     -scriptPath <ghidraDir> -postScript NoReturnFix.java
//
// @category Decompilator

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.FunctionIterator;
import ghidra.program.model.listing.Instruction;
import ghidra.program.model.listing.InstructionIterator;
import ghidra.program.model.symbol.FlowType;
import ghidra.program.model.symbol.Reference;
import ghidra.program.model.symbol.ReferenceIterator;

public class NoReturnFix extends GhidraScript {

	private static final Set<String> KNOWN_NORETURN = new HashSet<>(Arrays.asList(
		"exit", "_exit", "_Exit", "quick_exit", "abort", "_abort", "terminate",
		"__stack_chk_fail", "__stack_chk_fail_local", "__assert_fail", "_assert",
		"longjmp", "_longjmp", "siglongjmp", "__cxa_throw", "__cxa_rethrow",
		"_Unwind_Resume", "ExitProcess", "TerminateProcess", "FatalExit",
		"RaiseException", "RaiseFailFastException", "RtlExitUserProcess",
		"__fastfail", "_CxxThrowException", "rust_begin_unwind", "panic",
		"runtime.throw", "runtime.fatalthrow", "runtime.gopanic", "runtime.goexit"
	));

	private static final Set<String> TRAP_MNEMONICS = new HashSet<>(Arrays.asList(
		"hlt", "ud2", "ud1", "ud0", "int3", "brk", "trap", "bkpt", "svc"
	));

	@Override
	protected void run() throws Exception {
		int inspected = 0;
		int kept = 0;
		List<Function> toClear = new ArrayList<>();

		FunctionIterator it = currentProgram.getFunctionManager().getFunctions(true);
		while (it.hasNext()) {
			if (monitor.isCancelled()) {
				break;
			}
			Function f = it.next();
			if (f.isExternal() || !f.hasNoReturn()) {
				continue;
			}
			inspected++;
			if (isKnownNoReturn(f)) {
				kept++;
				continue;
			}
			if (hasReturnInstruction(f) || hasReturningCaller(f)) {
				toClear.add(f);
			}
			else {
				kept++;
			}
		}

		int cleared = 0;
		if (!toClear.isEmpty()) {
			int tx = currentProgram.startTransaction("Decompilator: NoReturnFix");
			boolean commit = false;
			try {
				for (Function f : toClear) {
					f.setNoReturn(false);
					cleared++;
				}
				commit = true;
			}
			finally {
				currentProgram.endTransaction(tx, commit);
			}
		}

		String summary = String.format(
			"{\"inspected\":%d,\"cleared\":%d,\"kept\":%d}",
			inspected, cleared, kept);
		println("#DCB-NORETURN-FIX\t" + summary);
		println(String.format(
			"NoReturnFix: inspected %d no-return functions, cleared %d false flags, kept %d.",
			inspected, cleared, kept));
	}

	private static boolean isKnownNoReturn(Function f) {
		String shortName = f.getName();
		String fullName = f.getName(true);
		if (KNOWN_NORETURN.contains(shortName) || KNOWN_NORETURN.contains(fullName)) {
			return true;
		}
		String lower = shortName.toLowerCase(Locale.ROOT);
		return lower.contains("stack_chk_fail")
			|| lower.contains("exitprocess")
			|| lower.contains("abort")
			|| lower.contains("panic_fmt")
			|| lower.contains("throw_bad");
	}

	private boolean hasReturnInstruction(Function f) {
		InstructionIterator instrs = currentProgram.getListing().getInstructions(f.getBody(), true);
		while (instrs.hasNext()) {
			Instruction instr = instrs.next();
			FlowType flow = instr.getFlowType();
			if (flow.isTerminal() && !flow.isCall()) {
				String mnem = instr.getMnemonicString().toLowerCase(Locale.ROOT);
				if (!TRAP_MNEMONICS.contains(mnem)) {
					return true;
				}
			}
		}
		return false;
	}

	private boolean hasReturningCaller(Function f) {
		ReferenceIterator refs = currentProgram.getReferenceManager().getReferencesTo(f.getEntryPoint());
		int checked = 0;
		while (refs.hasNext() && checked < 64) {
			Reference r = refs.next();
			if (!r.getReferenceType().isCall()) {
				continue;
			}
			checked++;
			Address callAddr = r.getFromAddress();
			Function caller = currentProgram.getFunctionManager().getFunctionContaining(callAddr);
			Instruction callInstr = currentProgram.getListing().getInstructionAt(callAddr);
			if (caller == null || callInstr == null) {
				continue;
			}
			Address fallthrough = callInstr.getFallThrough();
			if (fallthrough == null) {
				try {
					fallthrough = callAddr.add(callInstr.getLength());
				}
				catch (Exception e) {
					continue;
				}
			}
			if (caller.getBody().contains(fallthrough)) {
				Instruction next = currentProgram.getListing().getInstructionAt(fallthrough);
				if (next != null) {
					String mnem = next.getMnemonicString().toLowerCase(Locale.ROOT);
					if (!TRAP_MNEMONICS.contains(mnem) && !mnem.equals("nop") && !mnem.equals("int")) {
						return true;
					}
				}
			}
		}
		return false;
	}
}
