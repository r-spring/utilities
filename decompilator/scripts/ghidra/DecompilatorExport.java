// Decompilator: export the current program as one C file per function, with an
// index, the defined strings, the imports and the exports.
//
// Arguments (after the script name on the analyzeHeadless command line):
//   1. output folder
//   2. per-function timeout in seconds (optional, default 60)
//
// Written in Java because Ghidra 12 no longer ships Jython by default; a Java
// script runs on Ghidra 11.x and 12.x alike (Ghidra compiles it with its JDK).
//
// Progress is printed to stdout as
//   #DECOMPILE-PROGRESS,<index>,<total>,<function name>
// and the run ends with
//   #DECOMPILE-STATUS,ok,<total>,<failed>,<main file relative to the output folder>
//
// @category Decompilator

import java.io.IOException;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

import ghidra.app.decompiler.DecompInterface;
import ghidra.app.decompiler.DecompileOptions;
import ghidra.app.decompiler.DecompileResults;
import ghidra.app.decompiler.DecompiledFunction;
import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.address.AddressIterator;
import ghidra.program.model.listing.Data;
import ghidra.program.model.listing.DataIterator;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.FunctionIterator;
import ghidra.program.model.listing.Program;
import ghidra.program.model.symbol.Namespace;
import ghidra.program.model.symbol.SourceType;
import ghidra.program.model.symbol.Symbol;
import ghidra.program.model.symbol.SymbolIterator;
import ghidra.program.model.symbol.SymbolTable;

public class DecompilatorExport extends GhidraScript {

	private static final List<String> MAIN_NAMES = Arrays.asList("main", "_main", "wmain", "_wmain", "WinMain",
		"wWinMain", "_WinMain@16", "_wWinMain@16", "DllMain", "_DllMain@12");
	private static final int MAX_STRINGS = 200_000;

	private static class Row {
		String name;
		String address;
		long size;
		String status;
		String file;
		String reason;
	}

	@Override
	protected void run() throws Exception {
		String[] args = getScriptArgs();
		if (args.length < 1) {
			emit("#DECOMPILE-ERROR,the output folder argument is missing");
			return;
		}
		Path out = Paths.get(args[0]);
		int timeout = 60;
		if (args.length > 1) {
			try {
				timeout = Math.max(1, Integer.parseInt(args[1].trim()));
			}
			catch (NumberFormatException e) {
				// keep the default
			}
		}
		Path functionsDir = out.resolve("functions");
		Files.createDirectories(functionsDir);

		Program program = currentProgram;
		DecompInterface decompiler = new DecompInterface();
		DecompileOptions options = new DecompileOptions();
		options.grabFromProgram(program);
		decompiler.setOptions(options);
		decompiler.toggleCCode(true);
		decompiler.toggleSyntaxTree(false);
		decompiler.setSimplificationStyle("decompile");
		if (!decompiler.openProgram(program)) {
			emit("#DECOMPILE-ERROR,the decompiler did not start: " + oneLine(decompiler.getLastMessage()));
			return;
		}

		preferMainNames(program);

		List<Function> functions = new ArrayList<>();
		FunctionIterator it = program.getFunctionManager().getFunctions(true);
		while (it.hasNext()) {
			Function f = it.next();
			if (!f.isExternal()) {
				functions.add(f);
			}
		}
		int total = functions.size();
		List<Row> rows = new ArrayList<>();
		Set<String> usedFiles = new HashSet<>();
		int failed = 0;
		try {
			for (int i = 0; i < total; i++) {
				Function f = functions.get(i);
				Row row = new Row();
				row.name = f.getName(true);
				row.address = f.getEntryPoint().toString();
				row.size = f.getBody().getNumAddresses();
				row.file = uniqueFile(usedFiles, row.address, f.getName());
				emit("#DECOMPILE-PROGRESS," + (i + 1) + "," + total + "," + ascii(row.name));
				if (monitor.isCancelled()) {
					row.status = "cancelled";
					row.reason = "cancelled";
					rows.add(row);
					failed++;
					break;
				}
				StringBuilder body = new StringBuilder();
				body.append("/* ").append(comment(row.name)).append(" @ ").append(row.address);
				body.append(", ").append(row.size).append(" bytes");
				if (f.isThunk()) {
					body.append(", thunk");
				}
				body.append(" */\n\n");
				try {
					DecompileResults result = decompiler.decompileFunction(f, timeout, monitor);
					DecompiledFunction decompiled = result != null ? result.getDecompiledFunction() : null;
					if (result != null && result.decompileCompleted() && decompiled != null) {
						body.append(decompiled.getC());
						row.status = "ok";
					}
					else {
						String reason = result == null ? "no result" : oneLine(result.getErrorMessage());
						if (result != null && result.isTimedOut()) {
							reason = "timed out after " + timeout + " s";
							row.status = "timeout";
						}
						else {
							row.status = "failed";
						}
						if (reason.isEmpty()) {
							reason = "failed";
						}
						row.reason = reason;
						body.append("/* Decompiling failed: ").append(comment(reason)).append(" */\n");
						failed++;
					}
				}
				catch (Exception e) {
					row.status = "failed";
					row.reason = oneLine(String.valueOf(e));
					body.append("/* Decompiling failed: ").append(comment(row.reason)).append(" */\n");
					failed++;
				}
				write(functionsDir.resolve(row.file), body.toString());
				rows.add(row);
			}
		}
		finally {
			decompiler.dispose();
		}

		String primary = choosePrimary(program, functions, rows);
		writeIndex(out, program, rows, total, failed, primary);
		writeStrings(out.resolve("strings.txt"), program);
		writeImports(out.resolve("imports.txt"), program);
		writeExports(out.resolve("exports.txt"), program);
		emit("#DECOMPILE-STATUS,ok," + total + "," + failed + "," + (primary == null ? "" : primary));
	}

	/**
	 * Mach-O programs name the function at LC_MAIN "entry", with the program's own
	 * "_main" as a second label at the same address. Make such a main name the
	 * function's name, so the C code and the file say main.
	 */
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
			emit("#DECOMPILE-NOTE,could not rename the entry function: " + ascii(oneLine(String.valueOf(e))));
		}
		finally {
			// Always commit: an aborted nested transaction would undo the caller's work too.
			program.endTransaction(tx, true);
		}
	}

	/** The file of main (or WinMain, DllMain), else of an entry point, else the first function. */
	private String choosePrimary(Program program, List<Function> functions, List<Row> rows) {
		for (String wanted : MAIN_NAMES) {
			for (int i = 0; i < rows.size(); i++) {
				if (functions.get(i).getName().equals(wanted) && "ok".equals(rows.get(i).status)) {
					return "functions/" + rows.get(i).file;
				}
			}
		}
		SymbolTable symbols = program.getSymbolTable();
		AddressIterator entries = symbols.getExternalEntryPointIterator();
		while (entries.hasNext()) {
			Address a = entries.next();
			for (int i = 0; i < rows.size(); i++) {
				if (functions.get(i).getEntryPoint().equals(a)) {
					return "functions/" + rows.get(i).file;
				}
			}
		}
		return rows.isEmpty() ? null : "functions/" + rows.get(0).file;
	}

	private void writeIndex(Path out, Program program, List<Row> rows, int total, int failed, String primary)
			throws IOException {
		StringBuilder md = new StringBuilder();
		md.append("# ").append(markdown(program.getName())).append("\n\n");
		md.append("- Language: ").append(program.getLanguageID()).append("\n");
		md.append("- Compiler: ").append(program.getCompilerSpec().getCompilerSpecID()).append("\n");
		md.append("- Executable format: ").append(markdown(String.valueOf(program.getExecutableFormat()))).append("\n");
		md.append("- Functions: ").append(total).append(", failed or timed out: ").append(failed).append("\n");
		if (primary != null) {
			md.append("- Start here: [").append(primary).append("](").append(primary).append(")\n");
		}
		md.append("- Also: [strings.txt](strings.txt), [imports.txt](imports.txt), [exports.txt](exports.txt)\n\n");
		md.append("| Function | Address | Size | Status | File |\n|---|---|---:|---|---|\n");
		StringBuilder tsv = new StringBuilder("name\taddress\tsize\tstatus\tfile\treason\n");
		for (Row r : rows) {
			md.append("| ").append(markdown(r.name)).append(" | ").append(r.address).append(" | ").append(r.size);
			md.append(" | ").append(r.status).append(r.reason != null ? ": " + markdown(r.reason) : "");
			md.append(" | [").append(r.file).append("](functions/").append(r.file).append(") |\n");
			tsv.append(tab(r.name)).append('\t').append(r.address).append('\t').append(r.size).append('\t');
			tsv.append(r.status).append('\t').append("functions/").append(r.file).append('\t');
			tsv.append(r.reason == null ? "" : tab(r.reason)).append('\n');
		}
		write(out.resolve("index.md"), md.toString());
		write(out.resolve("functions.tsv"), tsv.toString());
	}

	private void writeStrings(Path file, Program program) throws IOException {
		try (Writer w = Files.newBufferedWriter(file, StandardCharsets.UTF_8)) {
			w.write("# address\tstring\n");
			DataIterator data = program.getListing().getDefinedData(true);
			int count = 0;
			while (data.hasNext() && count < MAX_STRINGS && !monitor.isCancelled()) {
				Data d = data.next();
				if (!d.hasStringValue()) {
					continue;
				}
				Object value = d.getValue();
				if (value == null) {
					continue;
				}
				w.write(d.getAddress() + "\t" + escape(value.toString()) + "\n");
				count++;
			}
		}
	}

	private void writeImports(Path file, Program program) throws IOException {
		try (Writer w = Files.newBufferedWriter(file, StandardCharsets.UTF_8)) {
			w.write("# library\tname\n");
			SymbolIterator symbols = program.getSymbolTable().getExternalSymbols();
			while (symbols.hasNext()) {
				Symbol s = symbols.next();
				Namespace parent = s.getParentNamespace();
				String library = parent == null || parent.isGlobal() ? "" : parent.getName();
				w.write(tab(library) + "\t" + tab(s.getName()) + "\n");
			}
		}
	}

	private void writeExports(Path file, Program program) throws IOException {
		try (Writer w = Files.newBufferedWriter(file, StandardCharsets.UTF_8)) {
			w.write("# address\tname\n");
			SymbolTable table = program.getSymbolTable();
			AddressIterator entries = table.getExternalEntryPointIterator();
			while (entries.hasNext()) {
				Address a = entries.next();
				Symbol s = table.getPrimarySymbol(a);
				w.write(a + "\t" + (s == null ? "" : tab(s.getName(true))) + "\n");
			}
		}
	}

	private static String uniqueFile(Set<String> used, String address, String name) {
		String safeName = name.replaceAll("[^A-Za-z0-9_.-]", "_");
		if (safeName.length() > 60) {
			safeName = safeName.substring(0, 60);
		}
		String base = address.replaceAll("[^A-Za-z0-9]", "_") + "_" + safeName;
		String file = base + ".c";
		for (int n = 2; !used.add(file.toLowerCase(Locale.ROOT)); n++) {
			file = base + "_" + n + ".c";
		}
		return file;
	}

	private static void write(Path file, String text) throws IOException {
		Files.write(file, text.getBytes(StandardCharsets.UTF_8));
	}

	private static void emit(String line) {
		System.out.println(line);
		System.out.flush();
	}

	private static String oneLine(String s) {
		return s == null ? "" : s.replaceAll("\\s+", " ").trim();
	}

	private static String comment(String s) {
		return oneLine(s).replace("*/", "* /");
	}

	private static String tab(String s) {
		return s == null ? "" : s.replace('\t', ' ').replace('\n', ' ').replace('\r', ' ');
	}

	private static String markdown(String s) {
		return tab(s).replace("|", "\\|");
	}

	private static String ascii(String s) {
		StringBuilder b = new StringBuilder();
		for (char c : s.toCharArray()) {
			b.append(c >= 0x20 && c < 0x7f && c != ',' ? c : '?');
		}
		return b.toString();
	}

	private static String escape(String s) {
		StringBuilder b = new StringBuilder();
		for (char c : s.toCharArray()) {
			switch (c) {
				case '\n':
					b.append("\\n");
					break;
				case '\r':
					b.append("\\r");
					break;
				case '\t':
					b.append("\\t");
					break;
				case '\\':
					b.append("\\\\");
					break;
				default:
					b.append(c < 0x20 ? String.format("\\x%02x", (int) c) : String.valueOf(c));
			}
		}
		return b.toString();
	}
}
