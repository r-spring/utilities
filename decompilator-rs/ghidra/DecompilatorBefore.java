// Decompilator: runs after Ghidra imported a program, before it is analysed.
//
// - Reports which analysis step is running: Ghidra's headless analyser says nothing until
//   it has finished, which takes hours for a very large program. A background thread looks
//   at what the analysing thread is doing every two seconds and prints
//   "#DECOMPILATOR-STEP <TAB> <analyser class> <TAB> <functions found so far>".
// - With the argument "quick" (a quick look), turns off the analysers that refine a
//   program without finding more of its functions and names. The full analysis, which
//   Decompilator runs afterwards from the start, does not get this argument.
//
// @category Decompilator

import java.util.Arrays;
import java.util.List;
import java.util.Map;

import ghidra.app.script.GhidraScript;
import ghidra.program.model.listing.Program;

public class DecompilatorBefore extends GhidraScript {

	private static final int LOOK_MS = 2000;
	private static final int REPEAT_MS = 10_000;

	/**
	 * Left out of a quick look. Measured on a 5 MB C++ DLL, whose full analysis took 266 s
	 * (and class recovery 450 s more): 60 s without these, with 91% of the functions found.
	 */
	private static final List<String> SLOW = Arrays.asList("Stack", "Decompiler Switch Analysis",
		"Decompiler Parameter ID", "Variadic Function Signature Override", "Scalar Operand References",
		"Call-Fixup Installer", "Embedded Media", "Windows x86 PE RTTI Analyzer", "Create Address Tables",
		"Aggressive Instruction Finder");
	/** One per processor family: "x86 Constant Reference Analyzer", "ARM Constant Reference Analyzer"... */
	private static final String SLOW_END = "Constant Reference Analyzer";

	@Override
	protected void run() throws Exception {
		watch(Thread.currentThread(), currentProgram);
		if (Arrays.asList(getScriptArgs()).contains("quick")) {
			Map<String, String> options = getCurrentAnalysisOptionsAndValues(currentProgram);
			for (String name : options.keySet()) {
				if (SLOW.contains(name) || name.endsWith(SLOW_END)) {
					setAnalysisOption(currentProgram, name, "false");
				}
			}
		}
	}

	private static void watch(Thread analysing, Program program) {
		Thread t = new Thread(() -> {
			String last = "";
			long said = 0;
			while (analysing.isAlive()) {
				try {
					String step = step(analysing.getStackTrace());
					long now = System.currentTimeMillis();
					if (step != null && (!step.equals(last) || now - said > REPEAT_MS)) {
						int functions = program.isClosed() ? 0 : program.getFunctionManager().getFunctionCount();
						System.out.println("#DECOMPILATOR-STEP\t" + step + "\t" + functions);
						System.out.flush();
						last = step;
						said = now;
					}
					Thread.sleep(LOOK_MS);
				}
				catch (InterruptedException e) {
					return;
				}
				catch (Exception e) {
					// The program is busy or closing: look again later.
					said = System.currentTimeMillis();
				}
			}
		}, "Decompilator progress");
		t.setDaemon(true);
		t.start();
	}

	/** The analyser (or script) at work, as its class name; null between steps. */
	private static String step(StackTraceElement[] stack) {
		for (int i = 0; i < stack.length; i++) {
			String name = stack[i].getClassName();
			if (name.startsWith("RecoverClassesFromRTTIScript")) {
				return "RecoverClassesFromRTTIScript";
			}
			if (name.startsWith("DecompilatorAnalysed")) {
				return "DecompilatorAnalysed";
			}
			if (i > 0 && name.endsWith(".AnalysisScheduler") && stack[i].getMethodName().equals("runAnalyzer")) {
				return simple(stack[i - 1].getClassName());
			}
		}
		return null;
	}

	private static String simple(String name) {
		String s = name.substring(name.lastIndexOf('.') + 1);
		int inner = s.indexOf('$');
		return inner > 0 ? s.substring(0, inner) : s;
	}
}