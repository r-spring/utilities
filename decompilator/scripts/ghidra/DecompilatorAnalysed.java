// Decompilator: runs once after Ghidra imported and analysed a program, before the
// project is saved. It touches only the program in the project.
//
// - Go programs whose functions Ghidra left unnamed (a stripped program, or a Go
//   release newer than Ghidra's Go support) get their names from the pclntab, the
//   function table every Go program carries for its own stack traces.
// - Rust v0 names lose their crate hashes: "hello[7b3d00984777dab]::main" becomes
//   "hello::main", as rustfilt prints it.
// - Mach-O programs name the function at LC_MAIN "entry", with the program's own
//   "_main" as a second label at the same address: the main name becomes the
//   function's name, so the C code and the file say main.
// - Windows programs without symbols: main (or WinMain) is the function Microsoft's C
//   runtime startup code calls right after it fetched the command line; it gets that name.
// - With the argument "rtti:<seconds>" (a C++ program without debug information), first
//   makes functions of the code that vtables point at and tells classes that share one
//   name apart, then runs Ghidra's
//   RecoverClassesFromRTTIScript, which names classes, their virtual functions and
//   vtables from the run-time type information. It is stopped after that many seconds, or
//   after as long as the analysis took (ten minutes at most). A failure there is reported, not fatal.
//   Then the virtual functions it left unnamed are put in their classes by reading the
//   vtables and type information directly, which takes seconds.
// - Rust: a crate namespace with a hash that sits next to the same crate without one
//   (both manglings in one program) is merged into it.
// - Prints "#DECOMPILATOR-NOTE <TAB> text" for what it did, and
//   "#DECOMPILATOR-ANALYSED <TAB> <function count>" so Decompilator knows the import
//   and analysis finished and the project can be reused.
//
// @category Decompilator

import java.lang.management.ManagementFactory;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.address.AddressOutOfBoundsException;
import ghidra.program.model.address.AddressSpace;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.FunctionIterator;
import ghidra.program.model.listing.FunctionManager;
import ghidra.program.model.listing.Instruction;
import ghidra.program.model.listing.Listing;
import ghidra.program.model.listing.Program;
import ghidra.program.model.mem.Memory;
import ghidra.program.model.mem.MemoryAccessException;
import ghidra.program.model.mem.MemoryBlock;
import ghidra.program.model.symbol.Namespace;
import ghidra.program.model.symbol.Reference;
import ghidra.program.model.symbol.SourceType;
import ghidra.program.model.symbol.Symbol;
import ghidra.program.model.symbol.SymbolIterator;
import ghidra.program.model.symbol.SymbolTable;
import ghidra.program.model.symbol.SymbolType;
import ghidra.util.task.TaskMonitor;
import ghidra.util.task.TimeoutTaskMonitor;

public class DecompilatorAnalysed extends GhidraScript {

	private static final List<String> MAIN_NAMES = Arrays.asList("main", "_main", "wmain", "_wmain", "WinMain",
		"wWinMain", "_WinMain@16", "_wWinMain@16", "DllMain", "_DllMain@12");
	private static final Pattern RUST_DISAMBIGUATOR = Pattern.compile("\\[[0-9a-f]{6,16}\\]");
	private static final Pattern RUST_CRATE = Pattern.compile("^[A-Za-z_][A-Za-z0-9_]*\\[[0-9a-f]{6,16}\\]$");
	/** An Itanium C++ ABI class name as a typeinfo object names it: "6Circle". */
	private static final Pattern ITANIUM_CLASS = Pattern.compile("^([1-9][0-9]{0,3})([A-Za-z_][A-Za-z0-9_]*)$");
	private static final int MAX_CREATED = 20_000;

	@Override
	protected void run() throws Exception {
		Program program = currentProgram;
		int rttiSeconds = rttiSeconds(getScriptArgs());
		boolean rtti = rttiSeconds > 0;
		int tx = program.startTransaction("Decompilator: names");
		try {
			if (rtti) {
				step("vtable functions", () -> {
					int n = functionsFromPointerTables(program);
					if (n > 0) {
						note("Made " + n + " functions from the code that vtables and other pointer tables point at.");
					}
				});
			}
			step("Go names", () -> {
				int n = recoverGoNames(program);
				if (n > 0) {
					note("Go: " + n + " function names read from the program's pclntab by Decompilator (Ghidra's own Go " +
						"analysis left them unnamed).");
				}
			});
			step("Rust names", () -> {
				int n = cleanRustNames(program);
				if (n > 0) {
					note("Rust: crate hashes removed from " + n + " names, as rustfilt shows them.");
				}
			});
			step("main names", () -> preferMainNames(program));
			step("the main function", () -> nameMsvcMain(program));
		}
		finally {
			// Always commit: an aborted nested transaction would undo the caller's work too.
			program.endTransaction(tx, true);
		}
		if (rtti) {
			int before = functionsInClasses(program);
			int tx1 = program.startTransaction("Decompilator: classes");
			try {
				step("telling classes with the same name apart", () -> {
					int n = separateClasses(program);
					if (n > 0) {
						note(n + " C++ classes had the name of another one (lambdas mostly): they end in _2, _3 and so on.");
					}
				});
			}
			finally {
				program.endTransaction(tx1, true);
			}
			recoverClasses(Math.min(rttiSeconds, secondsSoFar()));
			int tx2 = program.startTransaction("Decompilator: vtables");
			try {
				step("vtable names", () -> {
					int n = nameVtableFunctions(program) + nameVftableFunctions(program);
					if (n > 0) {
						note(n + " virtual functions put in their classes from the vtables.");
					}
				});
			}
			finally {
				program.endTransaction(tx2, true);
			}
			emit("#DECOMPILATOR-RTTI\t" + Math.max(0, functionsInClasses(program) - before));
		}
		int count = 0;
		FunctionIterator it = program.getFunctionManager().getFunctions(true);
		while (it.hasNext()) {
			if (!it.next().isExternal()) {
				count++;
			}
		}
		emit("#DECOMPILATOR-ANALYSED\t" + count);
	}

	private interface Step {
		void run() throws Exception;
	}

	/** One improvement; a failure is reported and the others still run. */
	private void step(String what, Step s) {
		try {
			s.run();
		}
		catch (Exception e) {
			note("Could not finish " + what + ": " + oneLine(String.valueOf(e)));
		}
	}

	private static void note(String text) {
		emit("#DECOMPILATOR-NOTE\t" + oneLine(text));
	}

	private static void emit(String line) {
		System.out.println(line);
		System.out.flush();
	}

	private static String oneLine(String s) {
		return s == null ? "" : s.replaceAll("\\s+", " ").trim();
	}

	/** The seconds in the argument "rtti:<seconds>"; 0 without it. (Not "=": a batch file splits arguments there.) */
	private static int rttiSeconds(String[] args) {
		for (String a : args) {
			if (a.matches("rtti:[1-9][0-9]{0,5}")) {
				return Integer.parseInt(a.substring(5));
			}
		}
		return 0;
	}

	/**
	 * Ghidra's class recovery, stopped after the given time: on a very large program it
	 * could otherwise use up the whole run, and the finished analysis would be lost with it.
	 * A script that is stopped keeps the changes it made.
	 */
	private void recoverClasses(int seconds) {
		TaskMonitor outer = monitor;
		TimeoutTaskMonitor limited = TimeoutTaskMonitor.timeoutIn(seconds, TimeUnit.SECONDS);
		monitor = limited; // runScript hands this script's monitor to the script it runs
		try {
			runScript("RecoverClassesFromRTTIScript.java");
		}
		catch (Exception e) {
			if (limited.didTimeout()) {
				emit("#DECOMPILATOR-RTTI-TIMEOUT\t" + seconds);
			}
			else {
				Throwable cause = e; // Ghidra wraps what went wrong in an InvocationTargetException without a message
				while (cause.getCause() != null && cause.getCause() != cause) {
					cause = cause.getCause();
				}
				emit("#DECOMPILATOR-RTTI-FAILED\t" + oneLine(String.valueOf(cause)));
			}
		}
		finally {
			limited.cancel(); // stops its timer
			monitor = outer;
		}
	}

	/**
	 * How long the import and the analysis took (this process does nothing else), at least a
	 * minute and at most ten. Class recovery gets no more than that: it names nothing before its
	 * very end, and on a program with many classes it would use hours, or its whole limit, for
	 * nothing. The vtables are read directly afterwards in any case.
	 */
	private static int secondsSoFar() {
		return (int) Math.min(600, Math.max(60, ManagementFactory.getRuntimeMXBean().getUptime() / 1000));
	}

	/** Functions with a body that sit in a class. */
	private static int functionsInClasses(Program program) {
		int n = 0;
		FunctionIterator it = program.getFunctionManager().getFunctions(true);
		while (it.hasNext()) {
			Function f = it.next();
			if (!f.isExternal() && !f.isThunk() && f.getParentNamespace().getSymbol().getSymbolType() == SymbolType.CLASS) {
				n++;
			}
		}
		return n;
	}

	// ---------------------------------------------------------------------------------
	// main
	// ---------------------------------------------------------------------------------

	private void preferMainNames(Program program) throws Exception {
		SymbolTable table = program.getSymbolTable();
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

	/**
	 * Without symbols, a program built with Visual Studio 2015 or newer still shows where its
	 * main is: the C runtime's startup code fetches the command line and calls main with it.
	 * It reads "return wWinMain(&__ImageBase, 0, _get_wide_winmain_command_line(), show)" or
	 * "return main(*__p___argc(), *__p___argv(), _get_initial_narrow_environment())", so main
	 * is the first call after the last of those.
	 */
	private void nameMsvcMain(Program program) throws Exception {
		if (!"windows".equals(String.valueOf(program.getCompilerSpec().getCompilerSpecID()))) {
			return;
		}
		FunctionIterator it = program.getFunctionManager().getFunctions(true);
		while (it.hasNext()) {
			Function f = it.next();
			if (!f.isExternal() && !f.isThunk() && MAIN_NAMES.contains(f.getName())) {
				return; // it has its name already
			}
		}
		if (nameMain(program, "_get_wide_winmain_command_line", null, "wWinMain") ||
			nameMain(program, "_get_narrow_winmain_command_line", null, "WinMain") ||
			nameMain(program, "_get_initial_wide_environment", "__p___argc", "wmain")) {
			return;
		}
		nameMain(program, "_get_initial_narrow_environment", "__p___argc", "main");
	}

	/** Names main in the function that calls "fetch" (and "also", when given). */
	private boolean nameMain(Program program, String fetch, String also, String name) throws Exception {
		for (Function startup : callersOf(program, fetch)) {
			List<Function> calls = callsInOrder(program, startup);
			int last = -1;
			boolean hasAlso = also == null;
			boolean initterm = false;
			for (int i = 0; i < calls.size(); i++) {
				String callee = calls.get(i).getName();
				hasAlso |= callee.equals(also);
				initterm |= callee.equals("_initterm_e");
				if (callee.equals(fetch) || callee.startsWith("__p___") || callee.equals("__scrt_get_show_window_mode")) {
					last = i;
				}
			}
			if (!hasAlso || last < 0 || last + 1 >= calls.size()) {
				continue;
			}
			Function main = calls.get(last + 1);
			if (main.isExternal() || main.isThunk() || main.getSymbol().getSource() != SourceType.DEFAULT) {
				continue;
			}
			main.setName(name, SourceType.ANALYSIS);
			if (initterm && startup.getSymbol().getSource() == SourceType.DEFAULT) {
				startup.setName("__scrt_common_main_seh", SourceType.ANALYSIS);
			}
			note("The program does not carry the name of its main function; Decompilator found it through Microsoft's startup " +
				"code, which calls it, and named it " + name + ".");
			return true;
		}
		return false;
	}

	/** The functions that call an imported or runtime function of this name, directly or through a thunk. */
	private Set<Function> callersOf(Program program, String name) {
		FunctionManager fm = program.getFunctionManager();
		Set<Function> out = new LinkedHashSet<>();
		for (Symbol s : program.getSymbolTable().getSymbols(name)) {
			Function f = s.getSymbolType() == SymbolType.FUNCTION ? fm.getFunctionAt(s.getAddress()) : null;
			if (f == null) {
				continue;
			}
			// An imported function is called through a jump stub, which Ghidra makes a thunk.
			List<Function> targets = new ArrayList<>();
			targets.add(f);
			Address[] thunks = f.getFunctionThunkAddresses(true);
			if (thunks != null) {
				for (Address t : thunks) {
					Function stub = fm.getFunctionAt(t);
					if (stub != null) {
						targets.add(stub);
					}
				}
			}
			for (Function target : targets) {
				for (Function g : target.getCallingFunctions(monitor)) {
					if (!g.isThunk()) {
						out.add(g);
					}
				}
			}
		}
		return out;
	}

	/** What a function calls, in the order of its code; a call to a thunk counts as one to the function it jumps to. */
	private List<Function> callsInOrder(Program program, Function f) throws Exception {
		List<Function> out = new ArrayList<>();
		FunctionManager fm = program.getFunctionManager();
		for (Instruction i : program.getListing().getInstructions(f.getBody(), true)) {
			monitor.checkCancelled();
			if (!i.getFlowType().isCall()) {
				continue;
			}
			for (Reference r : i.getReferencesFrom()) {
				Function g = r.getReferenceType().isCall() ? fm.getFunctionAt(r.getToAddress()) : null;
				if (g == null) {
					continue;
				}
				Function target = g.isThunk() ? g.getThunkedFunction(true) : g;
				out.add(target != null ? target : g);
				break;
			}
		}
		return out;
	}

	// ---------------------------------------------------------------------------------
	// C++: functions that only vtables point at
	// ---------------------------------------------------------------------------------

	/**
	 * Virtual functions are called only through their vtable, so analysis of a stripped
	 * program can miss them; RTTI recovery cannot name a function that does not exist.
	 * Pointers in relocated read-only data (".data.rel.ro", where gcc puts vtables) that
	 * point at code no function covers become functions.
	 */
	private int functionsFromPointerTables(Program program) throws Exception {
		Memory memory = program.getMemory();
		FunctionManager fm = program.getFunctionManager();
		Listing listing = program.getListing();
		AddressSpace space = program.getAddressFactory().getDefaultAddressSpace();
		int ps = program.getDefaultPointerSize();
		if (ps != 4 && ps != 8) {
			return 0;
		}
		int created = 0;
		for (MemoryBlock b : memory.getBlocks()) {
			String name = b.getName();
			if (!b.isInitialized() || b.isExecute() || !name.startsWith(".data.rel.ro")) {
				continue;
			}
			Address start = b.getStart();
			long skip = start.getOffset() % ps == 0 ? 0 : ps - start.getOffset() % ps;
			for (long off = skip; off + ps <= b.getSize() && created < MAX_CREATED; off += ps) {
				monitor.checkCancelled();
				Address target;
				try {
					Address at = start.add(off);
					long value = ps == 8 ? memory.getLong(at) : memory.getInt(at) & 0xFFFFFFFFL;
					target = space.getAddress(value);
				}
				catch (Exception e) {
					continue;
				}
				MemoryBlock code = memory.getBlock(target);
				if (code == null || !code.isExecute() || fm.getFunctionContaining(target) != null) {
					continue;
				}
				if (listing.getInstructionContaining(target) != null && listing.getInstructionAt(target) == null) {
					continue;
				}
				if (listing.getDefinedDataContaining(target) != null) {
					continue;
				}
				disassemble(target);
				if (createFunction(target, null) != null) {
					created++;
				}
			}
		}
		return created;
	}

	// ---------------------------------------------------------------------------------
	// Go: names from the pclntab
	// ---------------------------------------------------------------------------------

	private static final class Pcln {
		Address base;
		int ptrSize;
		long nfunc;
		long textStart;
		long funcnameOffset;
		long pclnOffset;
	}

	/**
	 * Names the functions Ghidra left unnamed from the pclntab (Go 1.18 and newer: magic
	 * 0xfffffff0 or 0xfffffff1). Only functions with a placeholder name are renamed.
	 */
	private int recoverGoNames(Program program) throws Exception {
		Memory memory = program.getMemory();
		boolean golang = "golang".equals(String.valueOf(program.getCompilerSpec().getCompilerSpecID()));
		MemoryBlock section = null;
		for (MemoryBlock b : memory.getBlocks()) {
			if (b.isInitialized() && b.getName().endsWith("gopclntab")) {
				section = b;
			}
		}
		if (!golang && section == null) {
			return 0;
		}
		if (!getGlobalFunctions("main.main").isEmpty()) {
			return 0; // Ghidra's Go analysis or the symbol table named them already
		}
		Pcln p = section != null ? readHeader(memory, section.getStart()) : null;
		if (p == null) {
			p = searchPclntab(memory);
		}
		if (p == null) {
			String magic = "";
			if (section != null) {
				try {
					magic = String.format(" (its header starts 0x%08x, a layout Decompilator does not read)",
						memory.getInt(section.getStart()));
				}
				catch (Exception e) {
					// unreadable
				}
			}
			note("Go: no pclntab Decompilator can read was found" + magic + ", so the function names that " +
				"Ghidra left as placeholders stay that way.");
			return 0;
		}
		long text = p.textStart;
		if (text == 0) {
			MemoryBlock t = memory.getBlock(".text");
			if (t == null) {
				t = memory.getBlock("__text");
			}
			if (t == null) {
				return 0;
			}
			text = t.getStart().getOffset();
		}
		AddressSpace space = program.getAddressFactory().getDefaultAddressSpace();
		FunctionManager fm = program.getFunctionManager();
		Address functab = p.base.add(p.pclnOffset);
		Address names = p.base.add(p.funcnameOffset);
		int named = 0;
		int created = 0;
		for (long i = 0; i < p.nfunc; i++) {
			monitor.checkCancelled();
			try {
				long entryOff = memory.getInt(functab.add(i * 8)) & 0xFFFFFFFFL;
				long funcOff = memory.getInt(functab.add(i * 8 + 4)) & 0xFFFFFFFFL;
				int nameOff = memory.getInt(functab.add(funcOff).add(4));
				if (nameOff < 0) {
					continue;
				}
				String name = cString(memory, names.add(nameOff), 512).replaceAll("\\s", "_");
				if (name.isEmpty()) {
					continue;
				}
				Address entry = space.getAddress(text + entryOff);
				Function f = fm.getFunctionAt(entry);
				if (f == null) {
					if (created >= MAX_CREATED || fm.getFunctionContaining(entry) != null) {
						continue;
					}
					disassemble(entry);
					f = createFunction(entry, null);
					if (f == null) {
						continue;
					}
					created++;
				}
				Symbol s = f.getSymbol();
				if (s == null || s.getSource() != SourceType.DEFAULT) {
					continue;
				}
				f.setName(name, SourceType.ANALYSIS);
				named++;
			}
			catch (Exception e) {
				// one bad entry does not stop the others
			}
		}
		return named;
	}

	/** A pclntab without its own section (PE programs, or stripped section headers), found by its header. */
	private Pcln searchPclntab(Memory memory) throws Exception {
		byte[] le1 = { (byte) 0xf1, (byte) 0xff, (byte) 0xff, (byte) 0xff, 0, 0 };
		byte[] le0 = { (byte) 0xf0, (byte) 0xff, (byte) 0xff, (byte) 0xff, 0, 0 };
		byte[] be1 = { (byte) 0xff, (byte) 0xff, (byte) 0xff, (byte) 0xf1, 0, 0 };
		byte[] be0 = { (byte) 0xff, (byte) 0xff, (byte) 0xff, (byte) 0xf0, 0, 0 };
		List<byte[]> patterns = memory.isBigEndian() ? Arrays.asList(be1, be0) : Arrays.asList(le1, le0);
		for (MemoryBlock b : memory.getBlocks()) {
			if (!b.isInitialized() || b.isExecute()) {
				continue;
			}
			for (byte[] pattern : patterns) {
				Address from = b.getStart();
				for (int tries = 0; tries < 64 && from != null; tries++) {
					Address found = memory.findBytes(from, b.getEnd(), pattern, null, true, monitor);
					if (found == null) {
						break;
					}
					Pcln p = readHeader(memory, found);
					if (p != null) {
						return p;
					}
					from = found.next();
				}
			}
		}
		return null;
	}

	private static Pcln readHeader(Memory m, Address a) {
		try {
			int magic = m.getInt(a);
			if (magic != 0xfffffff1 && magic != 0xfffffff0) {
				return null;
			}
			if (m.getByte(a.add(4)) != 0 || m.getByte(a.add(5)) != 0) {
				return null;
			}
			int minLC = m.getByte(a.add(6));
			int ps = m.getByte(a.add(7));
			if ((minLC != 1 && minLC != 2 && minLC != 4) || (ps != 4 && ps != 8)) {
				return null;
			}
			Pcln p = new Pcln();
			p.base = a;
			p.ptrSize = ps;
			p.nfunc = word(m, a.add(8), ps);
			p.textStart = word(m, a.add(8 + 2L * ps), ps);
			p.funcnameOffset = word(m, a.add(8 + 3L * ps), ps);
			p.pclnOffset = word(m, a.add(8 + 7L * ps), ps);
			if (p.nfunc <= 0 || p.nfunc > 5_000_000 || p.funcnameOffset <= 0 || p.pclnOffset <= 0) {
				return null;
			}
			// The function table must be readable where the header says it is.
			m.getInt(a.add(p.pclnOffset + p.nfunc * 8));
			return p;
		}
		catch (Exception e) {
			return null;
		}
	}

	private static long word(Memory m, Address a, int size) throws MemoryAccessException {
		return size == 8 ? m.getLong(a) : m.getInt(a) & 0xFFFFFFFFL;
	}

	private static String cString(Memory m, Address a, int max) throws MemoryAccessException {
		byte[] buf = new byte[max];
		int n = m.getBytes(a, buf);
		int len = 0;
		while (len < n && buf[len] != 0) {
			len++;
		}
		return new String(buf, 0, len, StandardCharsets.UTF_8);
	}

	// ---------------------------------------------------------------------------------
	// Rust: v0 names without crate hashes
	// ---------------------------------------------------------------------------------

	private int cleanRustNames(Program program) {
		SymbolTable table = program.getSymbolTable();
		boolean rust = false;
		// Function and label names ("..::<std[2a3a..]::alloc::..>").
		List<Symbol> names = new ArrayList<>();
		SymbolIterator it = table.getAllSymbols(false);
		while (it.hasNext()) {
			Symbol s = it.next();
			if (s.getName().indexOf('[') >= 0 && RUST_DISAMBIGUATOR.matcher(s.getName()).find()) {
				names.add(s);
				rust |= RUST_CRATE.matcher(s.getName()).matches();
			}
		}
		// The namespaces the functions sit in ("hello[7b3d..]", "<hello[7b3d..]::Counter>"):
		// found through the functions, deepest first.
		Map<Long, Namespace> spaces = new HashMap<>();
		FunctionIterator fi = program.getFunctionManager().getFunctions(true);
		while (fi.hasNext()) {
			for (Namespace ns = fi.next().getParentNamespace(); ns != null && ns.getID() != Namespace.GLOBAL_NAMESPACE_ID; ns = ns.getParentNamespace()) {
				if (ns.getName().indexOf('[') >= 0 && RUST_DISAMBIGUATOR.matcher(ns.getName()).find()) {
					spaces.put(ns.getID(), ns);
					rust |= RUST_CRATE.matcher(ns.getName()).matches();
				}
			}
		}
		if (!rust) {
			return 0;
		}
		List<Namespace> deepestFirst = new ArrayList<>(spaces.values());
		deepestFirst.sort((x, y) -> Integer.compare(depth(y), depth(x)));
		int done = 0;
		int failed = 0;
		for (Symbol s : names) {
			try {
				String clean = RUST_DISAMBIGUATOR.matcher(s.getName()).replaceAll("");
				if (!clean.isEmpty() && !clean.equals(s.getName())) {
					s.setName(clean, s.getSource());
					done++;
				}
			}
			catch (Exception e) {
				// a placeholder or a name not allowed: keep it
			}
		}
		for (Namespace ns : deepestFirst) {
			try {
				Symbol s = ns.getSymbol();
				if (s == null) {
					continue;
				}
				String clean = RUST_DISAMBIGUATOR.matcher(s.getName()).replaceAll("");
				if (clean.isEmpty() || clean.equals(s.getName())) {
					continue;
				}
				Namespace same = table.getNamespace(clean, ns.getParentNamespace());
				if (same == null) {
					s.setName(clean, s.getSource());
				}
				else {
					// "hello[7b3d..]" next to a "hello" that legacy-mangled names made: what
					// is in it moves into that one, namespace by namespace.
					moveInto(table, s, same);
				}
				done++;
			}
			catch (Exception e) {
				if (failed++ < 5) {
					emit("Decompilator: Rust name kept: " + oneLine(String.valueOf(e)));
				}
			}
		}
		return done;
	}

	private static int depth(Namespace ns) {
		int d = 0;
		for (Namespace p = ns.getParentNamespace(); p != null && p.getID() != Namespace.GLOBAL_NAMESPACE_ID; p = p.getParentNamespace()) {
			d++;
		}
		return d;
	}

	/** Moves the contents of the namespace "from" into "target", merging namespaces of the same name; deletes "from" when it is empty. */
	private static void moveInto(SymbolTable table, Symbol from, Namespace target) {
		List<Symbol> children = new ArrayList<>();
		SymbolIterator it = table.getChildren(from);
		while (it.hasNext()) {
			children.add(it.next());
		}
		for (Symbol c : children) {
			SymbolType type = c.getSymbolType();
			Namespace same = type == SymbolType.NAMESPACE || type == SymbolType.CLASS
				? table.getNamespace(c.getName(), target) : null;
			try {
				if (same != null) {
					moveInto(table, c, same);
				}
				else {
					c.setNamespace(target);
				}
			}
			catch (Exception e) {
				// it stays where it is
			}
		}
		if (!table.getChildren(from).hasNext()) {
			from.delete();
		}
	}
	// ---------------------------------------------------------------------------------
	// C++: vtable functions into their classes (Itanium ABI: gcc, clang)
	// ---------------------------------------------------------------------------------

	/**
	 * RTTI recovery can leave virtual functions unnamed. A typeinfo object's second word
	 * points at the class's mangled name ("6Circle"); a vtable's second word points at the
	 * typeinfo, and the function pointers follow it. Functions there that still have a
	 * placeholder name move into the class as vfunctionN (N: the slot).
	 */
	private int nameVtableFunctions(Program program) throws Exception {
		Memory memory = program.getMemory();
		FunctionManager fm = program.getFunctionManager();
		AddressSpace space = program.getAddressFactory().getDefaultAddressSpace();
		int ps = program.getDefaultPointerSize();
		if (ps != 4 && ps != 8) {
			return 0;
		}
		List<long[]> words = new ArrayList<>();
		for (MemoryBlock b : memory.getBlocks()) {
			if (!b.isInitialized() || b.isExecute() || !b.getName().startsWith(".data.rel.ro")) {
				continue;
			}
			Address start = b.getStart();
			long skip = start.getOffset() % ps == 0 ? 0 : ps - start.getOffset() % ps;
			for (long off = skip; off + ps <= b.getSize(); off += ps) {
				Address at = start.add(off);
				try {
					words.add(new long[] { at.getOffset(), word(memory, at, ps) });
				}
				catch (MemoryAccessException e) {
					// not readable: skip the word
				}
			}
		}
		Map<Long, String> classOfTypeinfo = new HashMap<>();
		for (long[] w : words) {
			String mangled;
			try {
				Address p = space.getAddress(w[1]);
				MemoryBlock blk = memory.getBlock(p);
				if (blk == null || blk.isExecute() || !blk.isInitialized()) {
					continue;
				}
				mangled = cString(memory, p, 64);
			}
			catch (Exception e) {
				continue;
			}
			Matcher m = ITANIUM_CLASS.matcher(mangled);
			if (m.matches() && Integer.parseInt(m.group(1)) == m.group(2).length()) {
				classOfTypeinfo.put(w[0] - ps, m.group(2));
			}
		}
		int named = 0;
		for (int i = 0; i < words.size(); i++) {
			String cls = classOfTypeinfo.get(words.get(i)[1]);
			if (cls == null) {
				continue;
			}
			Namespace ns = null;
			for (int j = i + 1, slot = 1; j < words.size() && slot <= 256; j++, slot++) {
				monitor.checkCancelled();
				if (words.get(j)[0] != words.get(i)[0] + (long) (j - i) * ps) {
					break;
				}
				Address target;
				try {
					target = space.getAddress(words.get(j)[1]);
				}
				catch (Exception e) {
					break;
				}
				MemoryBlock blk = memory.getBlock(target);
				if (blk == null) {
					break;
				}
				if (!blk.isExecute()) {
					if ("EXTERNAL".equals(blk.getName())) {
						continue; // __cxa_pure_virtual and the like
					}
					break;
				}
				Function f = fm.getFunctionAt(target);
				if (f == null || f.getSymbol().getSource() != SourceType.DEFAULT) {
					continue;
				}
				try {
					if (ns == null) {
						ns = classNamespace(program, cls);
					}
					f.setParentNamespace(ns);
					f.setName("vfunction" + slot, SourceType.ANALYSIS);
					named++;
				}
				catch (Exception e) {
					// a name already taken in the class: leave this one
				}
			}
		}
		return named;
	}

	// ---------------------------------------------------------------------------------
	// C++: vtable functions into their classes (Microsoft's compiler)
	// ---------------------------------------------------------------------------------

	private static final int MAX_BASES = 1024;

	/**
	 * Classes in different source files can have one name: every file numbers its lambdas from
	 * one, so "<lambda_2>" and the templates made with it occur many times. Ghidra puts what
	 * belongs to them in a single class, and its class recovery stops at the first such class
	 * ("More than one Base Class Array") without naming anything. Each class has exactly one
	 * hierarchy descriptor: the first keeps the class, the others move to a class of their own
	 * with their array, locators, vtables, base class and type descriptors.
	 */
	private int separateClasses(Program program) throws Exception {
		int ps = program.getDefaultPointerSize();
		if (ps != 4 && ps != 8) {
			return 0;
		}
		Memory memory = program.getMemory();
		SymbolTable table = program.getSymbolTable();
		AddressSpace space = program.getAddressFactory().getDefaultAddressSpace();
		long image = ps == 8 ? program.getImageBase().getOffset() : 0;
		Map<Namespace, Set<Long>> hierarchies = new LinkedHashMap<>();
		SymbolIterator symbols = table.getSymbolIterator("RTTI_Class_Hierarchy_Descriptor*", true);
		while (symbols.hasNext()) {
			monitor.checkCancelled();
			Symbol s = symbols.next();
			if (!s.getParentNamespace().isGlobal()) {
				hierarchies.computeIfAbsent(s.getParentNamespace(), k -> new LinkedHashSet<>()).add(s.getAddress().getOffset());
			}
		}
		int made = 0;
		for (Map.Entry<Namespace, Set<Long>> e : hierarchies.entrySet()) {
			if (e.getValue().size() < 2) {
				continue;
			}
			monitor.checkCancelled();
			Namespace shared = e.getKey();
			Map<Long, Namespace> own = new HashMap<>(); // hierarchy descriptor -> its class
			Map<Long, Long> hierarchyOf = new HashMap<>(); // array or type descriptor -> hierarchy descriptor
			int number = 1;
			for (long h : e.getValue()) {
				hierarchyOf.put(image + word(memory, space.getAddress(h + 12), 4), h);
				if (number > 1) {
					while (table.getNamespace(shared.getName() + "_" + number, shared.getParentNamespace()) != null) {
						number++;
					}
					own.put(h, table.createClass(shared.getParentNamespace(), shared.getName() + "_" + number, SourceType.ANALYSIS));
					made++;
				}
				number++;
			}
			List<Symbol> types = new ArrayList<>();
			List<Symbol> members = new ArrayList<>();
			table.getSymbols(shared).forEach(members::add);
			for (Symbol s : members) {
				String name = s.getName();
				long at = s.getAddress().getOffset();
				try {
					Long h = null;
					if (name.startsWith("RTTI_Class_Hierarchy_Descriptor")) {
						h = at;
					}
					else if (name.startsWith("RTTI_Base_Class_Array")) {
						h = hierarchyOf.get(at);
					}
					else if (name.startsWith("RTTI_Base_Class_Descriptor")) {
						h = image + word(memory, space.getAddress(at + 24), 4);
						hierarchyOf.putIfAbsent(image + word(memory, space.getAddress(at), 4), h);
					}
					else if (name.startsWith("RTTI_Type_Descriptor")) {
						types.add(s);
					}
					else {
						long locator = name.startsWith("RTTI_Complete_Object_Locator") ? at
								: name.startsWith("vftable_meta_ptr") ? word(memory, space.getAddress(at), ps)
								: name.startsWith("vftable") ? word(memory, space.getAddress(at - ps), ps) : 0;
						if (locator != 0) {
							h = image + word(memory, space.getAddress(locator + 16), 4);
							hierarchyOf.putIfAbsent(image + word(memory, space.getAddress(locator + 12), 4), h);
						}
					}
					moveSymbol(s, own.get(h));
				}
				catch (MemoryAccessException | AddressOutOfBoundsException ex) {
					// not what its name says: it stays where it is
				}
			}
			for (Symbol s : types) {
				moveSymbol(s, own.get(hierarchyOf.get(s.getAddress().getOffset())));
			}
		}
		return made;
	}

	private static void moveSymbol(Symbol s, Namespace to) throws Exception {
		if (to != null) {
			s.setNamespace(to);
		}
	}

	/** A Microsoft vtable: its class and, as addresses of type descriptors, that class and its bases. */
	private static final class Vftable {
		Address at;
		Namespace cls;
		long type;
		Set<Long> bases;
	}

	/**
	 * Ghidra's RTTI analyser labels every "vftable" in its class. The pointer before the table
	 * leads to the class's list of base classes. An inherited function is in the tables of all
	 * the derived classes too: it belongs to the class that is a base of all the others that
	 * have it. A function without such a class (identical code of unrelated classes, merged by
	 * the linker) is left alone.
	 */
	private int nameVftableFunctions(Program program) throws Exception {
		int ps = program.getDefaultPointerSize();
		if (ps != 4 && ps != 8) {
			return 0;
		}
		Memory memory = program.getMemory();
		AddressSpace space = program.getAddressFactory().getDefaultAddressSpace();
		List<Vftable> tables = new ArrayList<>();
		Set<Address> starts = new HashSet<>();
		SymbolIterator symbols = program.getSymbolTable().getSymbolIterator("vftable*", true);
		while (symbols.hasNext()) {
			monitor.checkCancelled();
			Symbol s = symbols.next();
			if (s.getParentNamespace().isGlobal() || !starts.add(s.getAddress())) {
				continue;
			}
			Vftable t = new Vftable();
			t.at = s.getAddress();
			t.cls = s.getParentNamespace();
			if (readBases(program, memory, space, ps, t)) {
				tables.add(t);
			}
		}
		Map<Address, List<Vftable>> having = new HashMap<>();
		Map<Address, Integer> slotOf = new HashMap<>();
		for (Vftable t : tables) {
			monitor.checkCancelled();
			for (int slot = 0; slot < 1024; slot++) {
				Address at = t.at.add((long) slot * ps);
				if (slot > 0 && starts.contains(at)) {
					break;
				}
				Address target;
				try {
					target = space.getAddress(word(memory, at, ps));
				}
				catch (Exception e) {
					break;
				}
				MemoryBlock blk = memory.getBlock(target);
				if (blk == null || !blk.isExecute()) {
					break;
				}
				having.computeIfAbsent(target, k -> new ArrayList<>()).add(t);
				slotOf.putIfAbsent(target, slot + 1);
			}
		}
		int named = 0;
		FunctionManager fm = program.getFunctionManager();
		for (Map.Entry<Address, List<Vftable>> e : having.entrySet()) {
			monitor.checkCancelled();
			Function f = fm.getFunctionAt(e.getKey());
			if (f == null || f.getSymbol().getSource() != SourceType.DEFAULT) {
				continue;
			}
			Vftable owner = null;
			for (Vftable t : e.getValue()) {
				if (owner == null || t.bases.size() < owner.bases.size()) {
					owner = t;
				}
			}
			long type = owner.type;
			if (!e.getValue().stream().allMatch(t -> t.bases.contains(type))) {
				continue;
			}
			try {
				f.setParentNamespace(owner.cls);
				f.setName("vfunction" + slotOf.get(e.getKey()), SourceType.ANALYSIS);
				named++;
			}
			catch (Exception ex) {
				// a name already taken in the class: leave this one
			}
		}
		return named;
	}

	/**
	 * vftable[-1] -> complete object locator { signature, offset, cdOffset, type, hierarchy };
	 * hierarchy { signature, attributes, count, array }; array -> base { type, ... }, the class
	 * itself first. All are 32-bit: addresses in a 32-bit program, else offsets from the image base.
	 */
	private static boolean readBases(Program program, Memory memory, AddressSpace space, int ps, Vftable t) {
		long image = ps == 8 ? program.getImageBase().getOffset() : 0;
		try {
			Address locator = space.getAddress(word(memory, t.at.subtract(ps), ps));
			t.type = image + word(memory, locator.add(12), 4);
			Address hierarchy = space.getAddress(image + word(memory, locator.add(16), 4));
			long count = word(memory, hierarchy.add(8), 4);
			if (count < 1 || count > MAX_BASES) {
				return false;
			}
			Address array = space.getAddress(image + word(memory, hierarchy.add(12), 4));
			t.bases = new HashSet<>();
			for (long i = 0; i < count; i++) {
				Address base = space.getAddress(image + word(memory, array.add(4 * i), 4));
				t.bases.add(image + word(memory, base, 4));
			}
			return t.bases.contains(t.type);
		}
		catch (Exception e) {
			return false;
		}
	}

	private static Namespace classNamespace(Program program, String name) throws Exception {
		SymbolTable table = program.getSymbolTable();
		Namespace global = program.getGlobalNamespace();
		Namespace ns = table.getNamespace(name, global);
		return ns != null ? ns : table.createClass(global, name, SourceType.ANALYSIS);
	}
}
