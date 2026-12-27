// Decompilator-RS: persistent headless Ghidra bridge speaking Protocol 2 over stdin/stdout.
//
// Starts as the post-script of analyzeHeadless with "-process <program> -noanalysis" on an
// already-imported and analysed Ghidra project. Zero network ports, zero untrusted execution,
// constant-time session token authentication via DECOMPILATOR_BRIDGE_TOKEN, and EOF shutdown
// so the process never outlives its parent.
//
// Protocol 2 (UTF-8 lines; free text arguments are Base64 UTF-8; replies are pure ASCII JSON):
//   request   <token> TAB <id> TAB <command> [TAB <argument>]...
//   reply     #DCB TAB <id> TAB ok TAB <json>      or     #DCB TAB <id> TAB err TAB <json string>
//   progress  #DCB-PROGRESS TAB <id> TAB <done> TAB <total>
//   ready     #DCB-READY TAB <protocol> TAB <function count>
//
// Commands (T = Base64 UTF-8 text, N = integer):
//   ping
//   info
//   functions
//   decompile         T:target N:timeoutSeconds
//   dossier           T:target N:timeoutSeconds
//   xrefs             T:target
//   strings           N:offset N:limit T:contains
//   read_bytes        T:address N:length
//   search_bytes      T:hexPatternWithWildcards N:limit
//   segments
//   rename            T:target T:newName
//   batch_rename      T:pairsJson
//   define_types      T:cDeclarations
//   annotate_function T:target T:signature T:comment
//   checkpoint
//   export            T:folder N:aheadSeconds N:timeoutSeconds T:title T:notes
//   quit
//
// Pure Java so it compiles and runs identically on Ghidra 11.x and 12.x without Jython.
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
import java.util.LinkedHashMap;
import java.util.LinkedList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;

import ghidra.app.cmd.function.ApplyFunctionSignatureCmd;
import ghidra.app.decompiler.DecompInterface;
import ghidra.app.decompiler.DecompileOptions;
import ghidra.app.decompiler.DecompileResults;
import ghidra.app.decompiler.DecompiledFunction;
import ghidra.app.script.GhidraScript;
import ghidra.app.util.cparser.C.CParser;
import ghidra.app.util.parser.FunctionSignatureParser;
import ghidra.program.model.address.Address;
import ghidra.program.model.address.AddressIterator;
import ghidra.program.model.data.DataType;
import ghidra.program.model.data.DataTypeConflictHandler;
import ghidra.program.model.data.DataTypeManager;
import ghidra.program.model.data.FunctionDefinitionDataType;
import ghidra.program.model.listing.Data;
import ghidra.program.model.listing.DataIterator;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.FunctionIterator;
import ghidra.program.model.listing.Instruction;
import ghidra.program.model.listing.InstructionIterator;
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

	private static final int PROTOCOL = 2;
	private static final List<String> MAIN_NAMES = Arrays.asList("main", "_main", "wmain", "_wmain", "WinMain",
		"wWinMain", "_WinMain@16", "_wWinMain@16", "DllMain", "_DllMain@12");
	private static final int MAX_STRINGS = 200_000;
	private static final int MAX_REFERENCES = 500;
	private static final int MAX_LISTED_CALLS = 25;
	private static final int MAX_NAMESPACE_DEPTH = 4;
	private static final int MAX_RELATIVE_PATH = 160;
	private static final int MAX_DOSSIER_INSTRUCTIONS = 600;
	private static final int MAX_DOSSIER_STRINGS = 100;
	private static final int MAX_READ_BYTES = 65_536;
	private static final int MAX_SEARCH_MATCHES = 5_000;
	private static final int MAX_SEARCH_PATTERN_BYTES = 256;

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

	private static final class RenamePair {
		String target;
		String name;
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
			if (decompiler != null) {
				decompiler.dispose();
			}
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
			case "dossier":
				return dossier(function(text(a, 0)), number(a, 1, 60, 1, 3600));
			case "xrefs":
				return xrefs(text(a, 0));
			case "strings":
				return strings(number(a, 0, 0, 0, Integer.MAX_VALUE), number(a, 1, 200, 1, 5000), text(a, 2));
			case "read_bytes":
				return readBytes(text(a, 0), number(a, 1, 64, 1, MAX_READ_BYTES));
			case "search_bytes":
				return searchBytes(text(a, 0), number(a, 1, 100, 1, MAX_SEARCH_MATCHES));
			case "segments":
				return segments();
			case "rename":
				return rename(function(text(a, 0)), text(a, 1));
			case "batch_rename":
				return batchRename(text(a, 0));
			case "define_types":
				return defineTypes(text(a, 0));
			case "annotate_function":
				return annotateFunction(function(text(a, 0)), text(a, 1), text(a, 2));
			case "checkpoint":
				return checkpoint();
			case "decompile_all":
				return decompileAll(id, Paths.get(text(a, 0)), number(a, 1, 4, 1, 16), number(a, 2, 60, 1, 3600));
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
			"protocol", Integer.toString(PROTOCOL),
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
			"noReturn", Boolean.toString(f.hasNoReturn()),
			"nameSource", q(nameSource(f)),
			"comment", f.getComment() == null ? "null" : q(f.getComment()),
			"file", file == null ? q("") : q(file));
	}

	private static String ref(Function g) {
		return obj("address", q(g.getEntryPoint().toString()), "fullName", q(g.getName(true)));
	}

	/**
	 * Resolves a function by full name, short name, or address at/inside the function.
	 * Prefers real bodies over thunks when names collide.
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
		String s = t.trim();
		if (s.startsWith("0x") || s.startsWith("0X")) {
			s = s.substring(2);
		}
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

	private static Function withoutThunk(Function f) {
		if (f == null || !f.isThunk()) {
			return f;
		}
		Function target = f.getThunkedFunction(true);
		return target != null && !target.isExternal() ? target : f;
	}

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
				// keep partial callers
			}
		}
		return out;
	}

	private Set<Function> callees(Function f) {
		Set<Function> out = new HashSet<>();
		try {
			for (Function g : f.getCalledFunctions(monitor)) {
				out.add(withoutThunk(g));
			}
		}
		catch (Exception e) {
			// keep partial callees
		}
		return out;
	}

	private static List<Function> sorted(Collection<Function> fs) {
		List<Function> list = new ArrayList<>(fs);
		list.sort((x, y) -> x.getEntryPoint().compareTo(y.getEntryPoint()));
		return list;
	}

	// ---------------------------------------------------------------------------------
	// Decompiling & composite function dossier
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

	/**
	 * Composite one-shot function dossier: metadata + C pseudocode + disassembly instructions
	 * + callers + callees + referenced strings, minimizing agent round-trips.
	 */
	private String dossier(Function f, int timeout) {
		long t0 = System.currentTimeMillis();
		Result r = decompileOne(f, timeout);

		List<String> callerItems = new ArrayList<>();
		for (Function g : sorted(callers(f))) {
			callerItems.add(ref(g));
		}
		List<String> calleeItems = new ArrayList<>();
		for (Function g : sorted(callees(f))) {
			calleeItems.add(ref(g));
		}

		List<String> disasm = new ArrayList<>();
		boolean disasmTruncated = false;
		Map<Address, String> stringMap = new LinkedHashMap<>();
		InstructionIterator it = program.getListing().getInstructions(f.getBody(), true);
		while (it.hasNext()) {
			Instruction instr = it.next();
			if (disasm.size() < MAX_DOSSIER_INSTRUCTIONS) {
				String hexBytes = "";
				try {
					hexBytes = toHex(instr.getBytes());
				}
				catch (Exception e) {
					hexBytes = "";
				}
				disasm.add(obj(
					"address", q(instr.getAddress().toString()),
					"bytes", q(hexBytes),
					"text", q(instr.toString())));
			}
			else {
				disasmTruncated = true;
			}

			if (stringMap.size() < MAX_DOSSIER_STRINGS) {
				Reference[] outRefs = instr.getReferencesFrom();
				if (outRefs != null) {
					for (Reference refObj : outRefs) {
						Address to = refObj.getToAddress();
						if (to == null || stringMap.containsKey(to)) {
							continue;
						}
						Data d = program.getListing().getDefinedDataContaining(to);
						if (d != null && d.hasStringValue()) {
							Object val = d.getValue();
							if (val != null) {
								stringMap.put(d.getAddress(), val.toString());
								if (stringMap.size() >= MAX_DOSSIER_STRINGS) {
									break;
								}
							}
						}
					}
				}
			}
		}

		List<String> refStrings = new ArrayList<>();
		for (Map.Entry<Address, String> entry : stringMap.entrySet()) {
			refStrings.add(obj(
				"address", q(entry.getKey().toString()),
				"value", q(entry.getValue())));
		}

		return obj(
			"function", describe(f),
			"status", q(r.status),
			"c", r.code == null ? "null" : q(r.code),
			"error", r.error == null ? "null" : q(r.error),
			"disassembly", arr(disasm),
			"disassemblyTruncated", Boolean.toString(disasmTruncated),
			"callers", arr(callerItems),
			"callees", arr(calleeItems),
			"strings", arr(refStrings),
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
			"/* Not decompiled yet. */\n";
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
	// Memory inspection, search, segments
	// ---------------------------------------------------------------------------------

	private String readBytes(String addrText, int length) throws Exception {
		Address at = address(addrText);
		if (at == null) {
			throw new IllegalArgumentException("invalid address: " + addrText);
		}
		MemoryBlock block = program.getMemory().getBlock(at);
		if (block == null) {
			throw new IllegalArgumentException("address is not in any memory block: " + addrText);
		}
		if (!block.isInitialized()) {
			return obj(
				"address", q(at.toString()),
				"block", q(block.getName()),
				"initialized", "false",
				"length", "0",
				"hex", q(""),
				"ascii", q(""));
		}
		long avail = block.getEnd().subtract(at) + 1L;
		int count = (int) Math.min(length, Math.min(avail, MAX_READ_BYTES));
		byte[] buf = new byte[count];
		int actuallyRead = program.getMemory().getBytes(at, buf);
		byte[] slice = actuallyRead == count ? buf : Arrays.copyOf(buf, Math.max(0, actuallyRead));
		StringBuilder printable = new StringBuilder(slice.length);
		for (byte b : slice) {
			int v = b & 0xff;
			printable.append(v >= 0x20 && v < 0x7f ? (char) v : '.');
		}
		return obj(
			"address", q(at.toString()),
			"block", q(block.getName()),
			"initialized", "true",
			"length", Integer.toString(slice.length),
			"hex", q(toHex(slice)),
			"ascii", q(printable.toString()));
	}

	/**
	 * Searches initialized memory blocks for a hex byte pattern with optional "??" wildcards
	 * (e.g. "48 89 5c 24 ?? 57 48 83 ec").
	 */
	private String searchBytes(String rawPattern, int limit) throws Exception {
		String trimmed = rawPattern.trim();
		if (trimmed.isEmpty()) {
			throw new IllegalArgumentException("empty hex pattern");
		}
		List<Integer> patternValues = new ArrayList<>();
		String[] tokens = trimmed.split("\\s+");
		if (tokens.length == 1 && trimmed.length() > 2 && trimmed.length() % 2 == 0) {
			// Allow contiguous hex string like "48895c24??57".
			for (int i = 0; i < trimmed.length(); i += 2) {
				patternValues.add(parsePatternByte(trimmed.substring(i, i + 2)));
			}
		}
		else {
			for (String tok : tokens) {
				if (!tok.isEmpty()) {
					patternValues.add(parsePatternByte(tok));
				}
			}
		}
		if (patternValues.isEmpty() || patternValues.size() > MAX_SEARCH_PATTERN_BYTES) {
			throw new IllegalArgumentException("pattern must be 1 to " + MAX_SEARCH_PATTERN_BYTES + " bytes");
		}
		int patLen = patternValues.size();
		byte[] pat = new byte[patLen];
		byte[] mask = new byte[patLen];
		for (int i = 0; i < patLen; i++) {
			int v = patternValues.get(i);
			if (v < 0) {
				pat[i] = 0;
				mask[i] = 0;
			}
			else {
				pat[i] = (byte) v;
				mask[i] = (byte) 0xff;
			}
		}

		List<String> matches = new ArrayList<>();
		boolean truncated = false;
		for (MemoryBlock block : program.getMemory().getBlocks()) {
			if (!block.isInitialized() || block.getSize() < patLen) {
				continue;
			}
			Address cursor = block.getStart();
			Address end = block.getEnd();
			while (cursor != null && cursor.compareTo(end) <= 0) {
				if (monitor.isCancelled()) {
					truncated = true;
					break;
				}
				Address found = program.getMemory().findBytes(cursor, end, pat, mask, true, monitor);
				if (found == null) {
					break;
				}
				if (matches.size() >= limit) {
					truncated = true;
					break;
				}
				Function fn = program.getFunctionManager().getFunctionContaining(found);
				matches.add(obj(
					"address", q(found.toString()),
					"block", q(block.getName()),
					"function", fn == null ? "null" : ref(fn)));
				if (found.equals(end)) {
					break;
				}
				try {
					cursor = found.add(1);
				}
				catch (Exception e) {
					break;
				}
			}
			if (truncated) {
				break;
			}
		}
		return obj(
			"pattern", q(trimmed),
			"count", Integer.toString(matches.size()),
			"truncated", Boolean.toString(truncated),
			"matches", arr(matches));
	}

	private static int parsePatternByte(String tok) {
		if (tok.equals("??") || tok.equals("?")) {
			return -1;
		}
		if (tok.length() != 2) {
			throw new IllegalArgumentException("invalid hex byte token: " + tok);
		}
		try {
			return Integer.parseInt(tok, 16) & 0xff;
		}
		catch (NumberFormatException e) {
			throw new IllegalArgumentException("invalid hex byte token: " + tok);
		}
	}

	private String segments() {
		List<String> items = new ArrayList<>();
		for (MemoryBlock b : program.getMemory().getBlocks()) {
			String perms = (b.isRead() ? "r" : "-") + (b.isWrite() ? "w" : "-") + (b.isExecute() ? "x" : "-");
			items.add(obj(
				"name", q(b.getName()),
				"start", q(b.getStart().toString()),
				"end", q(b.getEnd().toString()),
				"size", Long.toString(b.getSize()),
				"permissions", q(perms),
				"read", Boolean.toString(b.isRead()),
				"write", Boolean.toString(b.isWrite()),
				"execute", Boolean.toString(b.isExecute()),
				"initialized", Boolean.toString(b.isInitialized()),
				"volatile", Boolean.toString(b.isVolatile()),
				"comment", b.getComment() == null ? "null" : q(b.getComment())));
		}
		return arr(items);
	}

	// ---------------------------------------------------------------------------------
	// References, strings, renaming, types, annotations, checkpoint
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
			program.endTransaction(tx, true);
		}
		return describe(f);
	}

	/**
	 * Renames multiple functions in a single Ghidra transaction.
	 * Accepts JSON array of {"target":"...","name":"..."} objects or [["target","name"], ...].
	 */
	private String batchRename(String pairsJson) throws Exception {
		List<RenamePair> pairs = parseRenamePairs(pairsJson);
		List<String> renamed = new ArrayList<>();
		List<String> failed = new ArrayList<>();
		int tx = program.startTransaction("Decompilator: batch_rename (" + pairs.size() + ")");
		try {
			for (RenamePair p : pairs) {
				String newName = p.name == null ? "" : p.name.trim();
				if (newName.isEmpty() || newName.length() > 200) {
					failed.add(obj("target", q(p.target), "name", q(newName), "error",
						q("a function name has 1 to 200 characters")));
					continue;
				}
				try {
					Function f = function(p.target);
					f.setName(newName, SourceType.USER_DEFINED);
					renamed.add(describe(f));
				}
				catch (Exception e) {
					failed.add(obj("target", q(p.target), "name", q(newName), "error", q(oneLine(String.valueOf(e)))));
				}
			}
		}
		finally {
			program.endTransaction(tx, true);
		}
		return obj(
			"renamedCount", Integer.toString(renamed.size()),
			"failedCount", Integer.toString(failed.size()),
			"renamed", arr(renamed),
			"failed", arr(failed));
	}

	/**
	 * Parses C struct/union/enum/typedef declarations using Ghidra's built-in CParser
	 * and registers them into the program's DataTypeManager.
	 */
	private String defineTypes(String cDecls) throws Exception {
		String src = cDecls.trim();
		if (src.isEmpty()) {
			throw new IllegalArgumentException("empty C declarations");
		}
		DataTypeManager dtm = program.getDataTypeManager();
		List<String> added = new ArrayList<>();
		Set<String> seen = new HashSet<>();
		int tx = program.startTransaction("Decompilator: define_types");
		boolean commit = false;
		try {
			CParser parser = new CParser(dtm, true, null);
			DataType last = parser.parse(src);
			if (last != null) {
				DataType resolved = dtm.addDataType(last, DataTypeConflictHandler.REPLACE_HANDLER);
				if (resolved != null && seen.add(resolved.getPathName())) {
					added.add(q(resolved.getPathName()));
				}
			}
			collectParsedTypes(dtm, parser.getComposites(), seen, added);
			collectParsedTypes(dtm, parser.getEnums(), seen, added);
			collectParsedTypes(dtm, parser.getTypes(), seen, added);
			commit = true;
		}
		finally {
			program.endTransaction(tx, commit);
		}
		return obj("count", Integer.toString(added.size()), "types", arr(added));
	}

	private static void collectParsedTypes(DataTypeManager dtm, Map<String, DataType> parsed, Set<String> seen,
			List<String> added) {
		if (parsed == null) {
			return;
		}
		for (DataType dt : parsed.values()) {
			if (dt == null) {
				continue;
			}
			DataType resolved = dtm.addDataType(dt, DataTypeConflictHandler.REPLACE_HANDLER);
			if (resolved != null && seen.add(resolved.getPathName())) {
				added.add(q(resolved.getPathName()));
			}
		}
	}

	/**
	 * Applies an optional C function signature (via FunctionSignatureParser + ApplyFunctionSignatureCmd)
	 * and/or plate comment to a function inside a single transaction.
	 */
	private String annotateFunction(Function f, String sigText, String commentText) throws Exception {
		String cleanSig = sigText == null ? "" : sigText.trim();
		String cleanComment = commentText == null ? "" : commentText;
		if (cleanSig.isEmpty() && cleanComment.isEmpty()) {
			throw new IllegalArgumentException("provide at least a signature or a comment");
		}
		boolean signatureApplied = false;
		boolean commentApplied = false;
		int tx = program.startTransaction("Decompilator: annotate " + f.getName());
		boolean commit = false;
		try {
			if (!cleanSig.isEmpty()) {
				FunctionSignatureParser parser = new FunctionSignatureParser(program.getDataTypeManager(), null);
				FunctionDefinitionDataType parsedSig = parser.parse(f.getSignature(), cleanSig);
				if (parsedSig == null) {
					throw new IllegalArgumentException("could not parse signature: " + cleanSig);
				}
				ApplyFunctionSignatureCmd cmd = new ApplyFunctionSignatureCmd(
					f.getEntryPoint(), parsedSig, SourceType.USER_DEFINED, true, true);
				if (!cmd.applyTo(program, monitor)) {
					throw new IllegalStateException("ApplyFunctionSignatureCmd failed: " + cmd.getStatusMsg());
				}
				signatureApplied = true;
			}
			if (!cleanComment.isEmpty()) {
				f.setComment(cleanComment);
				commentApplied = true;
			}
			commit = true;
		}
		finally {
			program.endTransaction(tx, commit);
		}
		return obj(
			"function", describe(f),
			"signatureApplied", Boolean.toString(signatureApplied),
			"commentApplied", Boolean.toString(commentApplied));
	}

	/**
	 * Persists in-memory renames, types, and annotations back to the Ghidra project database.
	 */
	private String checkpoint() throws Exception {
		if (!program.canSave()) {
			return obj("saved", "false", "name", q(program.getName()), "reason", q("program is read-only"));
		}
		program.save("Decompilator checkpoint", monitor);
		return obj("saved", "true", "name", q(program.getName()));
	}

	// ---------------------------------------------------------------------------------
	// Export: the output folder (Protocol 1 compatibility)
	// ---------------------------------------------------------------------------------

	private String export(String id, Path folder, int aheadSeconds, int timeout, String title, String notes)
			throws Exception {
		Path out = folder.toAbsolutePath().normalize();
		Files.createDirectories(out.resolve("functions"));
		Function primary = choosePrimary();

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
		md.append(", pending: ").append(pending).append("\n");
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
		md.append("\n| Function | Address | Size | Status | File |\n|---|---|---:|---|---|\n");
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
	// Minimal zero-dependency JSON parser for batch_rename payloads
	// ---------------------------------------------------------------------------------

	private static final class JsonCursor {
		final String s;
		int pos;

		JsonCursor(String s) {
			this.s = s;
		}

		void skipWs() {
			while (pos < s.length() && Character.isWhitespace(s.charAt(pos))) {
				pos++;
			}
		}

		char peek() {
			skipWs();
			if (pos >= s.length()) {
				throw new IllegalArgumentException("unexpected end of JSON");
			}
			return s.charAt(pos);
		}

		void expect(char c) {
			skipWs();
			if (pos >= s.length() || s.charAt(pos) != c) {
				throw new IllegalArgumentException("expected '" + c + "' at offset " + pos);
			}
			pos++;
		}

		String readString() {
			expect('"');
			StringBuilder out = new StringBuilder();
			while (pos < s.length()) {
				char c = s.charAt(pos++);
				if (c == '"') {
					return out.toString();
				}
				if (c == '\\') {
					if (pos >= s.length()) {
						throw new IllegalArgumentException("unterminated escape in JSON string");
					}
					char esc = s.charAt(pos++);
					switch (esc) {
						case '"':
						case '\\':
						case '/':
							out.append(esc);
							break;
						case 'b':
							out.append('\b');
							break;
						case 'f':
							out.append('\f');
							break;
						case 'n':
							out.append('\n');
							break;
						case 'r':
							out.append('\r');
							break;
						case 't':
							out.append('\t');
							break;
						case 'u':
							if (pos + 4 > s.length()) {
								throw new IllegalArgumentException("invalid \\u escape");
							}
							out.append((char) Integer.parseInt(s.substring(pos, pos + 4), 16));
							pos += 4;
							break;
						default:
							throw new IllegalArgumentException("unknown JSON escape: \\" + esc);
					}
				}
				else {
					out.append(c);
				}
			}
			throw new IllegalArgumentException("unterminated JSON string");
		}
	}

	private static List<RenamePair> parseRenamePairs(String json) {
		JsonCursor cur = new JsonCursor(json);
		List<RenamePair> out = new ArrayList<>();
		cur.expect('[');
		cur.skipWs();
		if (cur.pos < cur.s.length() && cur.s.charAt(cur.pos) == ']') {
			cur.pos++;
			return out;
		}
		while (true) {
			char next = cur.peek();
			RenamePair pair = new RenamePair();
			if (next == '{') {
				cur.expect('{');
				while (true) {
					String key = cur.readString();
					cur.expect(':');
					String val = cur.readString();
					if (key.equals("target") || key.equals("address") || key.equals("from")) {
						pair.target = val;
					}
					else if (key.equals("name") || key.equals("new_name") || key.equals("to")) {
						pair.name = val;
					}
					char sep = cur.peek();
					if (sep == ',') {
						cur.pos++;
					}
					else if (sep == '}') {
						cur.pos++;
						break;
					}
					else {
						throw new IllegalArgumentException("expected ',' or '}' in rename object");
					}
				}
			}
			else if (next == '[') {
				cur.expect('[');
				pair.target = cur.readString();
				cur.expect(',');
				pair.name = cur.readString();
				cur.expect(']');
			}
			else {
				throw new IllegalArgumentException("expected object or 2-element array in batch_rename");
			}
			if (pair.target == null || pair.name == null) {
				throw new IllegalArgumentException("batch_rename entry missing target or name");
			}
			out.add(pair);
			char sep = cur.peek();
			if (sep == ',') {
				cur.pos++;
			}
			else if (sep == ']') {
				cur.pos++;
				break;
			}
			else {
				throw new IllegalArgumentException("expected ',' or ']' in batch_rename array");
			}
		}
		return out;
	}

	// ---------------------------------------------------------------------------------
	// Files & helpers
	// ---------------------------------------------------------------------------------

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

	private static String safeFolder(String s) {
		String t = safe(s, 40).replaceAll("^\\.+", "_").replaceAll("\\.+$", "_");
		if (t.isEmpty() || t.matches("(?i)(con|prn|aux|nul|com[0-9]|lpt[0-9])(\\..*)?")) {
			t = "_" + t;
		}
		return t;
	}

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

	private static String toHex(byte[] bytes) {
		char[] digits = "0123456789abcdef".toCharArray();
		char[] out = new char[bytes.length * 2];
		for (int i = 0; i < bytes.length; i++) {
			int v = bytes[i] & 0xff;
			out[i * 2] = digits[v >>> 4];
			out[i * 2 + 1] = digits[v & 0x0f];
		}
		return new String(out);
	}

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

	/** Second-try timeout (10 minutes) for huge functions that timed out on the first pass. */
	private static final int LONG_RETRY_TIMEOUT = 600;
	/** How often a long parallel decompile checkpoints functions.tsv to disk. */
	private static final long CHECKPOINT_EVERY_MS = 60_000L;

	private String decompileAll(String id, Path outDir, int workerCount, int timeoutSeconds) throws Exception {
		Files.createDirectories(outDir);
		int total = functions.size();
		int threads = Math.max(1, Math.min(workerCount, Math.max(1, total)));
		ConcurrentLinkedQueue<Function> queue = new ConcurrentLinkedQueue<>(functions);
		ConcurrentLinkedQueue<Function> retryQueue = new ConcurrentLinkedQueue<>();
		java.util.concurrent.ConcurrentHashMap<Address, String> statuses = new java.util.concurrent.ConcurrentHashMap<>();
		for (Function f : functions) {
			statuses.put(f.getEntryPoint(), "pending");
		}
		AtomicInteger done = new AtomicInteger(0);
		AtomicInteger succeeded = new AtomicInteger(0);
		AtomicInteger failed = new AtomicInteger(0);
		AtomicInteger timedOut = new AtomicInteger(0);
		AtomicInteger retried = new AtomicInteger(0);
		java.util.concurrent.atomic.AtomicLong lastSaved = new java.util.concurrent.atomic.AtomicLong(
			System.currentTimeMillis());
		ExecutorService pool = Executors.newFixedThreadPool(threads);
		List<Future<?>> futures = new ArrayList<>();
		try {
			for (int w = 0; w < threads; w++) {
				futures.add(pool.submit(() -> {
					DecompInterface local = new DecompInterface();
					DecompileOptions opts = new DecompileOptions();
					opts.grabFromProgram(program);
					local.setOptions(opts);
					local.toggleCCode(true);
					local.toggleSyntaxTree(false);
					local.setSimplificationStyle("decompile");
					if (!local.openProgram(program)) {
						return;
					}
					try {
						while (true) {
							boolean isRetry = false;
							Function f = queue.poll();
							if (f == null) {
								f = retryQueue.poll();
								if (f == null) {
									break;
								}
								isRetry = true;
								retried.incrementAndGet();
							}
							int limitSecs = isRetry ? Math.max(timeoutSeconds, LONG_RETRY_TIMEOUT) : timeoutSeconds;
							try {
								DecompileResults res = local.decompileFunction(f, limitSecs, monitor);
								if (res != null && res.decompileCompleted()) {
									DecompiledFunction df = res.getDecompiledFunction();
									String code = df == null ? "" : df.getC();
									String rel = files.get(f.getEntryPoint());
									if (rel != null && !rel.isEmpty()) {
										Path dest = outDir.resolve(rel);
										if (dest.getParent() != null) {
											Files.createDirectories(dest.getParent());
										}
										Files.writeString(dest, code, StandardCharsets.UTF_8);
									}
									statuses.put(f.getEntryPoint(), "ok");
									succeeded.incrementAndGet();
								}
								else if (res != null && res.isTimedOut()) {
									if (!isRetry && LONG_RETRY_TIMEOUT > timeoutSeconds) {
										statuses.put(f.getEntryPoint(), "retrying");
										retryQueue.add(f);
										continue;
									}
									statuses.put(f.getEntryPoint(), "timeout");
									timedOut.incrementAndGet();
								}
								else {
									statuses.put(f.getEntryPoint(), "failed");
									failed.incrementAndGet();
								}
							}
							catch (Exception e) {
								statuses.put(f.getEntryPoint(), "failed");
								failed.incrementAndGet();
							}
							int d = done.incrementAndGet();
							long now = System.currentTimeMillis();
							if (now - lastSaved.get() >= CHECKPOINT_EVERY_MS
								&& lastSaved.compareAndSet(lastSaved.get(), now)) {
								writeDecompileAllTsv(outDir, statuses);
							}
							if (d == total || d % 25 == 0) {
								synchronized (DecompilatorBridge.class) {
									emit("#DCB-PROGRESS\t" + id + "\t" + d + "\t" + total);
								}
							}
						}
					}
					finally {
						local.dispose();
					}
				}));
			}
			for (Future<?> fut : futures) {
				fut.get();
			}
		}
		finally {
			pool.shutdownNow();
		}
		writeDecompileAllTsv(outDir, statuses);
		return obj(
			"outDir", q(outDir.toAbsolutePath().toString()),
			"workers", Integer.toString(threads),
			"total", Integer.toString(total),
			"succeeded", Integer.toString(succeeded.get()),
			"retried", Integer.toString(retried.get()),
			"failed", Integer.toString(failed.get()),
			"timedOut", Integer.toString(timedOut.get()));
	}

	private void writeDecompileAllTsv(Path outDir, Map<Address, String> statuses) {
		try {
			StringBuilder sb = new StringBuilder("address\tname\tsize\tstatus\tfile\n");
			for (Function f : functions) {
				String rel = files.getOrDefault(f.getEntryPoint(), "");
				String st = statuses.getOrDefault(f.getEntryPoint(), "pending");
				sb.append(f.getEntryPoint().toString()).append('\t')
					.append(tab(f.getName(true))).append('\t')
					.append(f.getBody().getNumAddresses()).append('\t')
					.append(st).append('\t')
					.append(tab(rel)).append('\n');
			}
			Path tmp = outDir.resolve("functions.tsv.tmp");
			Path dst = outDir.resolve("functions.tsv");
			Files.writeString(tmp, sb.toString(), StandardCharsets.UTF_8);
			Files.move(tmp, dst, StandardCopyOption.REPLACE_EXISTING);
		}
		catch (IOException ignored) {
			// Periodic checkpoint is best-effort; final write runs after workers join.
		}
	}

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
