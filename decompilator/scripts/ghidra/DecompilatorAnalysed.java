// Decompilator: runs once after Ghidra imported and analysed a program, before the
// project is saved. It touches only the program in the project.
//
// - Mach-O programs name the function at LC_MAIN "entry", with the program's own
//   "_main" as a second label at the same address: the main name becomes the
//   function's name, so the C code and the file say main.
// - With the argument "rtti" (a C++ program without debug information), runs Ghidra's
//   RecoverClassesFromRTTIScript, which names classes, their virtual functions and
//   vtables from the run-time type information. A failure there is reported, not fatal.
// - Prints "#DECOMPILATOR-ANALYSED <TAB> <function count>" so Decompilator knows the
//   import and analysis finished and the project can be reused.
//
// @category Decompilator

import java.util.Arrays;
import java.util.List;

import ghidra.app.script.GhidraScript;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.FunctionIterator;
import ghidra.program.model.listing.Program;
import ghidra.program.model.symbol.SourceType;
import ghidra.program.model.symbol.Symbol;
import ghidra.program.model.symbol.SymbolTable;

public class DecompilatorAnalysed extends GhidraScript {

	private static final List<String> MAIN_NAMES = Arrays.asList("main", "_main", "wmain", "_wmain", "WinMain",
		"wWinMain", "_WinMain@16", "_wWinMain@16", "DllMain", "_DllMain@12");

	@Override
	protected void run() throws Exception {
		Program program = currentProgram;
		preferMainNames(program);
		if (Arrays.asList(getScriptArgs()).contains("rtti")) {
			recoverClasses();
		}
		int count = 0;
		FunctionIterator it = program.getFunctionManager().getFunctions(true);
		while (it.hasNext()) {
			if (!it.next().isExternal()) {
				count++;
			}
		}
		System.out.println("#DECOMPILATOR-ANALYSED\t" + count);
		System.out.flush();
	}

	private void recoverClasses() {
		long t0 = System.currentTimeMillis();
		try {
			runScript("RecoverClassesFromRTTIScript.java");
			System.out.println("#DECOMPILATOR-NOTE\tC++ classes recovered from RTTI in " + (System.currentTimeMillis() - t0) / 1000 + " s");
		}
		catch (Exception e) {
			System.out.println("#DECOMPILATOR-RTTI-FAILED\t" + String.valueOf(e).replaceAll("\\s+", " "));
		}
		System.out.flush();
	}

	private void preferMainNames(Program program) {
		SymbolTable table = program.getSymbolTable();
		int tx = program.startTransaction("Decompilator: prefer main names");
		try {
			FunctionIterator it = program.getFunctionManager().getFunctions(true);
			while (it.hasNext()) {
				Function f = it.next();
				if (f.isExternal() || MAIN_NAMES.contains(f.getName())) {
					continue;
				}
				for (Symbol s : table.getSymbols(f.getEntryPoint())) {
					if (!MAIN_NAMES.contains(s.getName()) || s.isPrimary()) {
						continue;
					}
					String name = s.getName();
					SourceType source = s.getSource();
					s.setPrimary();
					if (!name.equals(f.getName())) {
						// The function kept its own name: drop the label and give its name to the function.
						s.delete();
						f.setName(name, source);
					}
					break;
				}
			}
		}
		catch (Exception e) {
			System.out.println("#DECOMPILATOR-NOTE\tcould not rename the entry function: " + e);
		}
		finally {
			// Always commit: an aborted nested transaction would undo the caller's work too.
			program.endTransaction(tx, true);
		}
	}
}
