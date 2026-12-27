// Decompilator: keep one analysed program open and answer requests on stdin.
//
// Decompilator starts this as the post-script of analyzeHeadless with
// "-process <program> -noanalysis", on a project an earlier run imported and
// analysed. It reads Ghidra's database and decompiles; it never runs the program,
// opens no network port and reads no file but the project.
//
// Protocol: UTF-8 lines. Free text in a request is Base64 (UTF-8), so a line never
// breaks; replies are pure ASCII JSON.
//   request   <token> TAB <id> TAB <command> [TAB <argument>]...
//   reply     #DCB TAB <id> TAB ok TAB <json>      or     #DCB TAB <id> TAB err TAB <json string>
//   progress  #DCB-PROGRESS TAB <id> TAB <done> TAB <total>
//   ready     #DCB-READY TAB <protocol> TAB <function count>
// The token comes from the environment variable DECOMPILATOR_BRIDGE_TOKEN. A request
// without it ends the session. End of input ends the session too, so the process
// never outlives the editor that started it.
//
// Commands (T = Base64 text, N = number):
//   info
//   functions
//   decompile  T:target N:timeout seconds
//   xrefs      T:target
//   strings    N:offset N:limit T:contains
//   rename     T:target T:new name
//   export     T:folder N:seconds to decompile ahead N:timeout seconds T:title T:notes (one per line)
//   quit
// A target is a function name, a full name ("Circle::area") or an address.
//
// Written in Java because Ghidra 12 no longer ships Jython by default; a Java script
// runs on Ghidra 11.x and 12.x alike (Ghidra compiles it with its JDK).
//
// @category Decompilator

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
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
import ghidra.program.model.mem.MemoryBlock;
import ghidra.program.model.symbol.ExternalLocation;
import ghidra.program.model.symbol.Namespace;
import ghidra.program.model.symbol.RefType;
import ghidra.program.model.symbol.Reference;
import ghidra.program.model.symbol.ReferenceIterator;
import ghidra.program.model.symbol.SourceType;
import ghidra.program.model.symbol.Symbol;
import ghidra.program.model.symbol.SymbolIterator;
import ghidra.program.model.symbol.SymbolTable;

public class DecompilatorBridge extends GhidraScript {

	private static final int PROTOCOL = 1;
	private static final List<String> MAIN_NAMES = Arrays.asList("main", "_main", "wmain", "_wmain", "WinMain",
		"wWinMain", "_WinMain@16", "_wWinMain@16", "DllMain", "_DllMain@12");
	private static final int MAX_STRINGS = 200_000;
	private static final int MAX_REFERENCES = 500;
	private static final int MAX_LISTED_CALLS = 25;
	private static final int MAX_NAMESPACE_DEPTH = 4;
	private static final int MAX_RELATIVE_PATH = 160;

	private Program program;
	private DecompInterface decompiler;
	/** Functions with a body, in address order. */
	private List<Function> functions;
	/** Function entry -> its file, relative to the output folder ("functions/..."). */
	private Map<Address, String> files;

	private static final class Result {
		String status;
		String code;
		String error;
	}

	private static final class Row {
		Function function;
		String status;
		String reason;
	}

	@Override
	protected void run() throws Exception {
		program = currentProgram;
		String token = System.getenv("DECOMPILATOR_BRIDGE_TOKEN");
		if (token == null || token.length() < 32) {
			emit("#DCB-FATAL\tthe session token is missing");
			return;
		}
		loadFunctions();
		openDecompiler();
		BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
		emit("#DCB-READY\t" + PROTOCOL + "\t" + functions.size());
		try {
			String line;
			while ((line = in.readLine()) != null) {
				String[] parts = line.split("\t", -1);
				if (parts.length < 3 || !sameToken(parts[0], token) || !parts[1].matches("[0-9]{1,15}")) {
					emit("#DCB-FATAL\ta request came without the session token");
					break;
				}
				String id = parts[1];
				String command = parts[2];
				String[] args = Arrays.copyOfRange(parts, 3, parts.length);
				if (command.equals("quit")) {
					emit("#DCB\t" + id + "\tok\tnull");
					break;
				}
				String reply;
				try {
					reply = "#DCB\t" + id + "\tok\t" + handle(id, command, args);
				}
				catch (Throwable t) {
					reply = "#DCB\t" + id + "\terr\t" + q(oneLine(String.valueOf(t)));
				}
				emit(reply);
			}
		}
		finally {
			decompiler.dispose();
		}
	}

	private String handle(String id, String command, String[] a) throws Exception {
		switch (command) {
			case "ping":
				return "true";
			case "info":
				return info();
			case "functions":
				return functionList();
			case "decompile":
				return decompile(function(text(a, 0)), number(a, 1, 60, 1, 3600));
			case "xrefs":
				return xrefs(text(a, 0));
			case "strings":
				return strings(number(a, 0, 0, 0, Integer.MAX_VALUE), number(a, 1, 200, 1, 5000), text(a, 2));
			case "rename":
				return rename(function(text(a, 0)), text(a, 1));
			case "export":
				return export(id, Paths.get(text(a, 0)), number(a, 1, 30, 0, 86_400), number(a, 2, 60, 1, 3600),
					text(a, 3), text(a, 4));
			default:
				throw new IllegalArgumentException("unknown command: " + command);
		}
	}

	// ---------------------------------------------------------------------------------
	// Program and functions
	// ---------------------------------------------------------------------------------

	private void loadFunctions() {
		functions = new ArrayList<>();
		FunctionIterator it = program.getFunctionManager().getFunctions(true);
		while (it.hasNext()) {
			Function f = it.next();
			if (!f.isExternal()) {
				functions.add(f);
			}
		}
		files = assignFiles(functions);
	}

	private void openDecompiler() {
		decompiler = new DecompInterface();
		DecompileOptions options = new DecompileOptions();
		options.grabFromProgram(program);
		decompiler.setOptions(options);
		decompiler.toggleCCode(true);
		decompiler.toggleSyntaxTree(false);
		decompiler.setSimplificationStyle("decompile");
		if (!decompiler.openProgram(program)) {
			emit("#DCB-NOTE\tthe decompiler did not start: " + ascii(oneLine(decompiler.getLastMessage())));
		}
	}

	private String info() {
		List<String> entries = new ArrayList<>();
		AddressIterator it = program.getSymbolTable().getExternalEntryPointIterator();
		while (it.hasNext() && entries.size() < 100) {
			entries.add(q(it.next().toString()));
		}
		Function primary = choosePrimary();
		return obj(
			"name", q(program.getName()),
			"format", q(program.getExecutableFormat()),
			"language", q(String.valueOf(program.getLanguageID())),
			"compiler", q(String.valueOf(program.getCompilerSpec().getCompilerSpecID())),
			"imageBase", q(program.getImageBase().toString()),
			"entryPoints", arr(entries),
			"functionCount", Integer.toString(functions.size()),
			"primary", primary == null ? "null" : q(primary.getEntryPoint().toString()),
			"executableSha256", q(program.getExecutableSHA256()));
	}

	private String functionList() {
		List<String> items = new ArrayList<>(functions.size());
		for (Function f : functions) {
			items.add(describe(f));
		}
		return arr(items);
	}

	private String describe(Function f) {
		List<String> ns = new ArrayList<>();
		for (String n : namespaces(f)) {
			ns.add(q(n));
		}
		String file = files.get(f.getEntryPoint());
		return obj(
			"address", q(f.getEntryPoint().toString()),
			"name", q(f.getName()),
			"fullName", q(f.getName(true)),
			"namespace", arr(ns),
			"size", Long.toString(f.getBody().getNumAddresses()),
			"signature", q(signature(f)),
			"thunk", Boolean.toString(f.isThunk()),
			"nameSource", q(nameSource(f)),
			"file", file == null ? q("") : q(file));
	}

	private static String ref(Function g) {
		return obj("address", q(g.getEntryPoint().toString()), "fullName", q(g.getName(true)));
	}

	/**
	 * A function by full name, then by name, then by an address at or inside it. A name
	 * means the function itself, not a thunk that jumps to it (MSVC's incremental-link
	 * stubs carry the same name).
	 */
	private Function function(String target) {
		String t = target.trim();
		if (t.isEmpty()) {
			throw new IllegalArgumentException("no function was named");
		}
		Function thunk = null;
		for (int pass = 0; pass < 2; pass++) {
			for (Function f : functions) {
				if ((pass == 0 ? f.getName(true) : f.getName()).equals(t)) {
					if (!f.isThunk()) {
						return f;
					}
					if (thunk == null) {
						thunk = f;
					}
				}
			}
		}
		if (thunk != null) {
			return thunk;
		}
		Address a = address(t);
		if (a != null) {
			Function f = program.getFunctionManager().getFunctionContaining(a);
			if (f != null && !f.isExternal()) {
				return f;
			}
		}
		throw new IllegalArgumentException("no function " + t);
	}

	private Address address(String t) {
		String s = t.startsWith("0x") || t.startsWith("0X") ? t.substring(2) : t;
		if (!s.matches("[A-Za-z0-9_.:]{1,80}")) {
			return null;
		}
		try {
			return program.getAddressFactory().getAddress(s);
		}
		catch (Exception e) {
			return null;
		}
	}

	/**
	 * The program's own main: Go's main.main, else a global main (WinMain, DllMain), else
	 * one in any namespace, else an entry point. Never a thunk: a jump stub named main
	 * leads to the real one.
	 */
	private Function choosePrimary() {
		for (Function f : functions) {
			String full = f.getName(true);
			if (!f.isThunk() && (full.equals("main.main") || full.equals("main::main"))) {
				return f;
			}
		}
		for (String wanted : MAIN_NAMES) {
			for (Function f : functions) {
				if (!f.isThunk() && f.getName().equals(wanted) && f.getParentNamespace().isGlobal()) {
					return f;
				}
			}
		}
		for (String wanted : MAIN_NAMES) {
			for (Function f : functions) {
				if (!f.isThunk() && f.getName().equals(wanted) && !f.getName(true).startsWith("runtime")) {
					return f;
				}
			}
		}
		AddressIterator entries = program.getSymbolTable().getExternalEntryPointIterator();
		while (entries.hasNext()) {
			Function f = withoutThunk(program.getFunctionManager().getFunctionAt(entries.next()));
			if (f != null && !f.isExternal()) {
				return f;
			}
		}
		return functions.isEmpty() ? null : withoutThunk(functions.get(0));
	}

	/** The function a thunk jumps to, when it has a body here; else the function itself. */
	private static Function withoutThunk(Function f) {
		if (f == null || !f.isThunk()) {
			return f;
		}
		Function target = f.getThunkedFunction(true);
		return target != null && !target.isExternal() ? target : f;
	}

	/** The function and the thunks that jump to it (MSVC's incremental-link stubs, PLT entries). */
	private List<Function> withThunks(Function f) {
		List<Function> out = new ArrayList<>();
		out.add(f);
		try {
			Address[] thunks = f.getFunctionThunkAddresses(true);
			if (thunks != null) {
				for (Address t : thunks) {
					Function tf = program.getFunctionManager().getFunctionAt(t);
					if (tf != null && tf != f) {
						out.add(tf);
					}
				}
			}
		}
		catch (Exception e) {
			// no thunks
		}
		return out;
	}

	/** Functions that call this one, directly or through a thunk; thunks themselves are not callers. */
	private Set<Function> callers(Function f) {
		Set<Function> out = new HashSet<>();
		for (Function target : withThunks(f)) {
			try {
				for (Function g : target.getCallingFunctions(monitor)) {
					if (!g.isThunk()) {
						out.add(g);
					}
				}
			}
			catch (Exception e) {
				// keep what was found
			}
		}
		return out;
	}

	/** Functions this one calls; a call through a thunk counts as a call to the function it jumps to. */
	private Set<Function> callees(Function f) {
		Set<Function> out = new HashSet<>();
		try {
			for (Function g : f.getCalledFunctions(monitor)) {
				out.add(withoutThunk(g));
			}
		}
		catch (Exception e) {
			// keep what was found
		}
		return out;
	}

	private static List<Function> sorted(Collection<Function> fs) {
		List<Function> list = new ArrayList<>(fs);
		list.sort((x, y) -> x.getEntryPoint().compareTo(y.getEntryPoint()));
		return list;
	}

	// ---------------------------------------------------------------------------------
	// Decompiling
	// ---------------------------------------------------------------------------------

	private Result decompileOne(Function f, int timeout) {
		Result r = new Result();
		try {
			DecompileResults res = decompiler.decompileFunction(f, timeout, monitor);
			DecompiledFunction d = res != null ? res.getDecompiledFunction() : null;
			if (res != null && res.decompileCompleted() && d != null) {
				r.status = "ok";
				r.code = d.getC();
				return r;
			}
			if (res != null && res.isTimedOut()) {
				r.status = "timeout";
				r.error = "timed out after " + timeout + " s";
			}
			else {
				r.status = "failed";
				r.error = res == null ? "no result" : oneLine(res.getErrorMessage());
				if (r.error.isEmpty()) {
					r.error = "failed";
				}
			}
		}
		catch (Exception e) {
			r.status = "failed";
			r.error = oneLine(String.valueOf(e));
		}
		return r;
	}

	private String decompile(Function f, int timeout) {
		long t0 = System.currentTimeMillis();
		Result r = decompileOne(f, timeout);
		return obj(
			"function", describe(f),
			"status", q(r.status),
			"text", q(fileText(f, r)),
			"error", r.error == null ? "null" : q(r.error),
			"durationMs", Long.toString(System.currentTimeMillis() - t0));
	}

	private String header(Function f) {
		StringBuilder b = new StringBuilder();
		b.append("/* ").append(comment(f.getName(true))).append(" @ ").append(f.getEntryPoint());
		b.append(", ").append(f.getBody().getNumAddresses()).append(" bytes");
		if (f.isThunk()) {
			b.append(", thunk");
		}
		b.append(" */\n");
		b.append("/* Called by: ").append(comment(names(callers(f)))).append(" */\n");
		b.append("/* Calls: ").append(comment(names(callees(f)))).append(" */\n\n");
		return b.toString();
	}

	private String fileText(Function f, Result r) {
		if ("ok".equals(r.status)) {
			return header(f) + r.code;
		}
		return header(f) + "/* Decompiling failed: " + comment(r.error) + " */\n";
	}

	private String pendingText(Function f) {
		return header(f) + "/* decompilator:pending " + f.getEntryPoint() + " */\n" +
			"/* Not decompiled yet. Opened from the Decompilator view, this file is decompiled when it opens; " +
			"Ghidra keeps the analysed program, so that takes seconds. */\n";
	}

	private static String names(Set<Function> fs) {
		if (fs.isEmpty()) {
			return "none";
		}
		List<String> n = new ArrayList<>();
		for (Function g : fs) {
			n.add(g.getName(true));
		}
		Collections.sort(n);
		if (n.size() > MAX_LISTED_CALLS) {
			int more = n.size() - MAX_LISTED_CALLS;
			n = new ArrayList<>(n.subList(0, MAX_LISTED_CALLS));
			n.add("and " + more + " more");
		}
		return String.join(", ", n);
	}

	// ---------------------------------------------------------------------------------
	// References, strings, renaming
	// ---------------------------------------------------------------------------------

	private String xrefs(String target) {
		Function f;
		Address at;
		try {
			f = function(target);
			at = f.getEntryPoint();
		}
		catch (IllegalArgumentException e) {
			at = address(target.trim());
			if (at == null) {
				throw e;
			}
			f = program.getFunctionManager().getFunctionContaining(at);
		}
		List<String> callers = new ArrayList<>();
		List<String> callees = new ArrayList<>();
		if (f != null) {
			for (Function g : sorted(callers(f))) {
				callers.add(ref(g));
			}
			for (Function g : sorted(callees(f))) {
				callees.add(ref(g));
			}
		}
		// References to the address, and to the thunks that jump to the function.
		List<Address> targets = new ArrayList<>();
		targets.add(at);
		if (f != null && at.equals(f.getEntryPoint())) {
			for (Function t : withThunks(f)) {
				if (t != f) {
					targets.add(t.getEntryPoint());
				}
			}
		}
		List<String> refs = new ArrayList<>();
		for (Address to : targets) {
			ReferenceIterator it = program.getReferenceManager().getReferencesTo(to);
			while (it.hasNext() && refs.size() < MAX_REFERENCES) {
				Reference r = it.next();
				Function from = program.getFunctionManager().getFunctionContaining(r.getFromAddress());
				refs.add(obj(
					"from", q(r.getFromAddress().toString()),
					"to", q(r.getToAddress().toString()),
					"kind", q(kind(r.getReferenceType())),
					"fromFunction", from == null ? "null" : ref(from)));
			}
		}
		return obj("function", f == null ? "null" : ref(f), "callers", arr(callers), "callees", arr(callees),
			"references", arr(refs));
	}

	private static String kind(RefType t) {
		if (t.isCall()) {
			return "call";
		}
		if (t.isJump()) {
			return "jump";
		}
		if (t.isWrite()) {
			return "write";
		}
		if (t.isRead()) {
			return "read";
		}
		if (t.isData()) {
			return "data";
		}
		return "other";
	}

	private String strings(int offset, int limit, String contains) {
		String needle = contains.toLowerCase(Locale.ROOT);
		List<String> items = new ArrayList<>();
		int total = 0;
		DataIterator it = program.getListing().getDefinedData(true);
		while (it.hasNext() && total < MAX_STRINGS) {
			Data d = it.next();
			if (!d.hasStringValue()) {
				continue;
			}
			Object v = d.getValue();
			if (v == null) {
				continue;
			}
			String s = v.toString();
			if (!needle.isEmpty() && !s.toLowerCase(Locale.ROOT).contains(needle)) {
				continue;
			}
			if (total >= offset && items.size() < limit) {
				items.add(obj("address", q(d.getAddress().toString()), "value", q(s), "type",
					q(d.getDataType().getName())));
			}
			total++;
		}
		return obj("total", Integer.toString(total), "items", arr(items));
	}

	private String rename(Function f, String newName) throws Exception {
		String name = newName.trim();
		if (name.isEmpty() || name.length() > 200) {
			throw new IllegalArgumentException("a function name has 1 to 200 characters");
		}
		int tx = program.startTransaction("Decompilator: rename " + f.getName());
		try {
			f.setName(name, SourceType.USER_DEFINED);
		}
		finally {
			// Always commit: an aborted nested transaction would undo the caller's work too.
			program.endTransaction(tx, true);
		}
		return describe(f);
	}

	// ---------------------------------------------------------------------------------
	// Export: the output folder
	// ---------------------------------------------------------------------------------

	private String export(String id, Path folder, int aheadSeconds, int timeout, String title, String notes)
			throws Exception {
		Path out = folder.toAbsolutePath().normalize();
		Files.createDirectories(out.resolve("functions"));
		Function primary = choosePrimary();

		// main first, then functions with real names, then the rest, each in address order.
		List<Function> order = new ArrayList<>();
		if (primary != null) {
			order.add(primary);
		}
		for (Function f : functions) {
			if (f != primary && named(f)) {
				order.add(f);
			}
		}
		for (Function f : functions) {
			if (f != primary && !named(f)) {
				order.add(f);
			}
		}

		long deadline = System.currentTimeMillis() + aheadSeconds * 1000L;
		Map<Address, Row> rows = new HashMap<>();
		int decompiled = 0;
		int failed = 0;
		int pending = 0;
		int done = 0;
		for (Function f : order) {
			Row row = new Row();
			row.function = f;
			String text;
			if (f == primary || System.currentTimeMillis() < deadline) {
				Result r = decompileOne(f, timeout);
				row.status = r.status;
				row.reason = r.error;
				if ("ok".equals(r.status)) {
					decompiled++;
				}
				else {
					failed++;
				}
				text = fileText(f, r);
			}
			else {
				row.status = "pending";
				pending++;
				text = pendingText(f);
			}
			write(out, files.get(f.getEntryPoint()), text);
			rows.put(f.getEntryPoint(), row);
			done++;
			if (done % 10 == 0 || done == order.size()) {
				emit("#DCB-PROGRESS\t" + id + "\t" + done + "\t" + order.size());
			}
		}

		String primaryFile = primary == null ? null : files.get(primary.getEntryPoint());
		writeIndex(out, rows, title, notes, decompiled, failed, pending, primaryFile);
		writeStrings(out.resolve("strings.txt"));
		writeImports(out.resolve("imports.txt"));
		writeExports(out.resolve("exports.txt"));
		writeSections(out.resolve("sections.txt"));
		writeCallGraph(out.resolve("callgraph.txt"));
		return obj(
			"total", Integer.toString(functions.size()),
			"decompiled", Integer.toString(decompiled),
			"failed", Integer.toString(failed),
			"pending", Integer.toString(pending),
			"primary", primaryFile == null ? "null" : q(primaryFile));
	}

	private static boolean named(Function f) {
		Symbol s = f.getSymbol();
		return !f.isThunk() && s != null && s.getSource() != SourceType.DEFAULT;
	}

	private void writeIndex(Path out, Map<Address, Row> rows, String title, String notes, int decompiled,
			int failed, int pending, String primaryFile) throws IOException {
		StringBuilder md = new StringBuilder();
		md.append("# ").append(markdown(title.isEmpty() ? program.getName() : title)).append("\n\n");
		md.append("- Language: ").append(program.getLanguageID()).append("\n");
		md.append("- Compiler: ").append(program.getCompilerSpec().getCompilerSpecID()).append("\n");
		md.append("- Executable format: ").append(markdown(String.valueOf(program.getExecutableFormat()))).append("\n");
		md.append("- Image base: ").append(program.getImageBase()).append("\n");
		md.append("- Functions: ").append(functions.size()).append("; decompiled: ").append(decompiled);
		md.append(", failed or timed out: ").append(failed);
		md.append(", decompiled when opened: ").append(pending).append("\n");
		if (primaryFile != null) {
			md.append("- Start here: [").append(primaryFile).append("](").append(primaryFile).append(")\n");
		}
		md.append("- Also: [strings.txt](strings.txt), [imports.txt](imports.txt), [exports.txt](exports.txt), ");
		md.append("[sections.txt](sections.txt), [callgraph.txt](callgraph.txt), [functions.tsv](functions.tsv)\n");
		if (!notes.trim().isEmpty()) {
			md.append("\n## Notes\n\n");
			for (String n : notes.split("\n")) {
				if (!n.trim().isEmpty()) {
					md.append("- ").append(markdown(n.trim())).append("\n");
				}
			}
		}
		md.append("\nFunctions are grouped in folders by namespace or class. A function marked \"pending\" ");
		md.append("is decompiled when its file is opened from the Decompilator view.\n\n");
		md.append("| Function | Address | Size | Status | File |\n|---|---|---:|---|---|\n");
		StringBuilder tsv = new StringBuilder("name\taddress\tsize\tstatus\tfile\treason\tnamespace\n");
		for (Function f : functions) {
			Row r = rows.get(f.getEntryPoint());
			if (r == null) {
				continue;
			}
			String name = f.getName(true);
			String file = files.get(f.getEntryPoint());
			long size = f.getBody().getNumAddresses();
			md.append("| ").append(markdown(name)).append(" | ").append(f.getEntryPoint()).append(" | ").append(size);
			md.append(" | ").append(r.status).append(r.reason != null ? ": " + markdown(r.reason) : "");
			md.append(" | [").append(markdown(file.substring(file.lastIndexOf('/') + 1))).append("](").append(file);
			md.append(") |\n");
			tsv.append(tab(name)).append('\t').append(f.getEntryPoint()).append('\t').append(size).append('\t');
			tsv.append(r.status).append('\t').append(file).append('\t');
			tsv.append(r.reason == null ? "" : tab(r.reason)).append('\t');
			tsv.append(tab(String.join("::", namespaces(f)))).append('\n');
		}
		write(out, "index.md", md.toString());
		write(out, "functions.tsv", tsv.toString());
	}

	private void writeStrings(Path file) throws IOException {
		try (Writer w = Files.newBufferedWriter(file, StandardCharsets.UTF_8)) {
			w.write("# address\tstring\n");
			DataIterator data = program.getListing().getDefinedData(true);
			int count = 0;
			while (data.hasNext() && count < MAX_STRINGS) {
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

	private void writeImports(Path file) throws IOException {
		try (Writer w = Files.newBufferedWriter(file, StandardCharsets.UTF_8)) {
			w.write("# library\tname\n");
			SymbolIterator symbols = program.getSymbolTable().getExternalSymbols();
			while (symbols.hasNext()) {
				Symbol s = symbols.next();
				// An imported C++ method sits in its class, and the class in the library:
				// "LIBTD.DLL" and "TER_TouchExeBase::runMain", not the class as the library.
				ExternalLocation location = program.getExternalManager().getExternalLocation(s);
				String library = location == null ? null : location.getLibraryName();
				StringBuilder name = new StringBuilder(s.getName());
				Namespace ns = s.getParentNamespace();
				while (ns != null && !ns.isGlobal() && !ns.isLibrary()) {
					name.insert(0, ns.getName() + "::");
					ns = ns.getParentNamespace();
				}
				if (library == null) {
					library = ns == null || ns.isGlobal() ? "" : ns.getName();
				}
				w.write(tab(library) + "\t" + tab(name.toString()) + "\n");
			}
		}
	}

	private void writeExports(Path file) throws IOException {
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

	private void writeSections(Path file) throws IOException {
		try (Writer w = Files.newBufferedWriter(file, StandardCharsets.UTF_8)) {
			w.write("# name\tstart\tend\tsize\tpermissions\tinitialized\n");
			for (MemoryBlock b : program.getMemory().getBlocks()) {
				String perms = (b.isRead() ? "r" : "-") + (b.isWrite() ? "w" : "-") + (b.isExecute() ? "x" : "-");
				w.write(tab(b.getName()) + "\t" + b.getStart() + "\t" + b.getEnd() + "\t" + b.getSize() + "\t" + perms +
					"\t" + (b.isInitialized() ? "yes" : "no") + "\n");
			}
		}
	}

	private void writeCallGraph(Path file) throws IOException {
		try (Writer w = Files.newBufferedWriter(file, StandardCharsets.UTF_8)) {
			w.write("# Each function, then \"-> \" the functions it calls and \"<- \" the functions that call it.\n");
			for (Function f : functions) {
				w.write(tab(f.getName(true)) + " @ " + f.getEntryPoint() + "\n");
				for (Function g : sorted(callees(f))) {
					w.write("  -> " + tab(g.getName(true)) + " @ " + g.getEntryPoint() + "\n");
				}
				for (Function g : sorted(callers(f))) {
					w.write("  <- " + tab(g.getName(true)) + " @ " + g.getEntryPoint() + "\n");
				}
			}
		}
	}

	// ---------------------------------------------------------------------------------
	// Files
	// ---------------------------------------------------------------------------------

	/**
	 * One file per function, in folders by namespace: functions/Circle/00101234_area.c.
	 * Names are reduced to safe characters; the address keeps files apart.
	 */
	private static Map<Address, String> assignFiles(List<Function> list) {
		Map<Address, String> out = new HashMap<>();
		Set<String> used = new HashSet<>();
		for (Function f : list) {
			String leaf = f.getEntryPoint().toString().replaceAll("[^A-Za-z0-9]", "_") + "_" + safe(f.getName(), 60);
			StringBuilder dir = new StringBuilder("functions/");
			List<String> ns = namespaces(f);
			for (int i = 0; i < ns.size() && i < MAX_NAMESPACE_DEPTH; i++) {
				dir.append(safeFolder(ns.get(i))).append('/');
			}
			String base = dir + leaf;
			if (base.length() > MAX_RELATIVE_PATH) {
				base = "functions/" + leaf;
			}
			String file = base + ".c";
			for (int n = 2; !used.add(file.toLowerCase(Locale.ROOT)); n++) {
				file = base + "_" + n + ".c";
			}
			out.put(f.getEntryPoint(), file);
		}
		return out;
	}

	private static List<String> namespaces(Function f) {
		LinkedList<String> parts = new LinkedList<>();
		Namespace ns = f.getParentNamespace();
		while (ns != null && !ns.isGlobal()) {
			parts.addFirst(ns.getName());
			ns = ns.getParentNamespace();
		}
		return parts;
	}

	private static String safe(String s, int max) {
		String t = s.replaceAll("[^A-Za-z0-9_.-]", "_");
		return t.length() > max ? t.substring(0, max) : t;
	}

	/** A folder name that is never ".", "..", hidden, a Windows device name, or ends in a dot. */
	private static String safeFolder(String s) {
		String t = safe(s, 40).replaceAll("^\\.+", "_").replaceAll("\\.+$", "_");
		if (t.isEmpty() || t.matches("(?i)(con|prn|aux|nul|com[0-9]|lpt[0-9])(\\..*)?")) {
			t = "_" + t;
		}
		return t;
	}

	/** Write a file inside the output folder, replacing it in one step. */
	private static void write(Path out, String relative, String text) throws IOException {
		Path target = out.resolve(relative).normalize();
		if (!target.startsWith(out)) {
			throw new IOException("refusing to write outside the output folder: " + relative);
		}
		Files.createDirectories(target.getParent());
		Path tmp = target.resolveSibling(target.getFileName() + ".tmp");
		Files.write(tmp, text.getBytes(StandardCharsets.UTF_8));
		Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
	}

	// ---------------------------------------------------------------------------------
	// Small helpers
	// ---------------------------------------------------------------------------------

	private static String signature(Function f) {
		try {
			return f.getSignature().getPrototypeString();
		}
		catch (Exception e) {
			return "";
		}
	}

	private static String nameSource(Function f) {
		Symbol s = f.getSymbol();
		SourceType source = s == null ? SourceType.DEFAULT : s.getSource();
		if (source == SourceType.USER_DEFINED) {
			return "user";
		}
		if (source == SourceType.IMPORTED) {
			return "imported";
		}
		if (source == SourceType.ANALYSIS) {
			return "analysis";
		}
		return source == SourceType.DEFAULT ? "default" : "analysis";
	}

	private static boolean sameToken(String given, String token) {
		try {
			return MessageDigest.isEqual(given.getBytes(StandardCharsets.UTF_8), token.getBytes(StandardCharsets.UTF_8));
		}
		catch (Exception e) {
			return false;
		}
	}

	private static String text(String[] a, int i) {
		if (i >= a.length || a[i].isEmpty()) {
			return "";
		}
		return new String(Base64.getDecoder().decode(a[i]), StandardCharsets.UTF_8);
	}

	private static int number(String[] a, int i, int fallback, int min, int max) {
		if (i >= a.length) {
			return fallback;
		}
		try {
			return Math.max(min, Math.min(max, Integer.parseInt(a[i].trim())));
		}
		catch (NumberFormatException e) {
			return fallback;
		}
	}

	/** A JSON string, ASCII only. */
	private static String q(String s) {
		if (s == null) {
			return "null";
		}
		StringBuilder b = new StringBuilder(s.length() + 16).append('"');
		for (int i = 0; i < s.length(); i++) {
			char c = s.charAt(i);
			switch (c) {
				case '"':
					b.append("\\\"");
					break;
				case '\\':
					b.append("\\\\");
					break;
				case '\n':
					b.append("\\n");
					break;
				case '\r':
					b.append("\\r");
					break;
				case '\t':
					b.append("\\t");
					break;
				default:
					if (c < 0x20 || c > 0x7e) {
						String h = Integer.toHexString(c);
						b.append("\\u");
						for (int k = h.length(); k < 4; k++) {
							b.append('0');
						}
						b.append(h);
					}
					else {
						b.append(c);
					}
			}
		}
		return b.append('"').toString();
	}

	/** A JSON object from key and encoded value pairs. */
	private static String obj(String... kv) {
		StringBuilder b = new StringBuilder("{");
		for (int i = 0; i + 1 < kv.length; i += 2) {
			if (i > 0) {
				b.append(',');
			}
			b.append(q(kv[i])).append(':').append(kv[i + 1]);
		}
		return b.append('}').toString();
	}

	private static String arr(Collection<String> items) {
		return "[" + String.join(",", items) + "]";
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
			b.append(c >= 0x20 && c < 0x7f ? c : '?');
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
