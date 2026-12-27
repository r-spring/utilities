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
//   export     T:folder N:seconds to decompile ahead N:timeout seconds T:title T:notes (one per line) N:workers
//   fill       T:folder N:seconds N:timeout seconds N:workers
//              Decompile functions an export left pending, and answer after that many seconds.
//              The workers go on in between, so call it again until "pending" is 0 (they stop by
//              themselves when no call comes); other requests are answered between two calls.
//              Functions that timed out are tried again at the end, with ten minutes each:
//              "retrying" says how many are left of those.
//   fillsave   T:folder
//              Bring the folder's index up to date with what fill did, and stop its workers.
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
import java.util.LinkedHashMap;
import java.util.LinkedList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Queue;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;

import ghidra.app.decompiler.DecompInterface;
import ghidra.app.decompiler.DecompileOptions;
import ghidra.app.decompiler.DecompileResults;
import ghidra.app.decompiler.DecompiledFunction;
import ghidra.app.script.GhidraScript;
import ghidra.framework.model.DomainFile;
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
import ghidra.util.task.TaskMonitor;
import ghidra.util.task.TaskMonitorAdapter;

public class DecompilatorBridge extends GhidraScript {

	private static final int PROTOCOL = 1;
	private static final List<String> MAIN_NAMES = Arrays.asList("main", "_main", "wmain", "_wmain", "WinMain",
		"wWinMain", "_WinMain@16", "_wWinMain@16", "DllMain", "_DllMain@12");
	private static final int MAX_STRINGS = 200_000;
	private static final int MAX_REFERENCES = 500;
	private static final int MAX_LISTED_CALLS = 25;
	private static final int MAX_NAMESPACE_DEPTH = 4;
	private static final int MAX_RELATIVE_PATH = 160;
	/** Functions listed in index.md; functions.tsv always has them all. */
	private static final int MAX_INDEX_ROWS = 5000;
	private static final int MAX_WORKERS = 64;
	private static final String TIMED_OUT = "timed out after ";
	/** How often a long fill writes the index: what is done must show even if it never gets to its end. */
	private static final long SAVE_EVERY_MS = 60_000;
	/** For a function that timed out, once the others are done: some of 20 KB and more need minutes. */
	private static final int LONG_TIMEOUT = 600;
	private static final String PENDING = "/* decompilator:pending ";
	private static final String FAILED = "/* Decompiling failed: ";

	private Program program;
	private DecompInterface decompiler;
	/** Functions with a body, in address order. */
	private List<Function> functions;
	/** Function entry -> its file, relative to the output folder ("functions/..."). */
	private Map<Address, String> files;

	/** Functions by full name and by name (never a thunk when the function itself has the name). */
	private Map<String, Function> byFullName;
	private Map<String, Function> byName;
	/** Who calls whom, for the whole program; read once by an export, dropped after it. */
	private Map<Function, Set<Function>> calledBy;
	private Map<Function, Set<Function>> calledFrom;
	private Map<Function, List<Function>> thunksOf;
	private Workers workers;
	private Fill fill;
	/** What this session renamed: not in the saved program, so not in the workers' copies of it. */
	private final Map<Address, String> renamed = new LinkedHashMap<>();

	private static final class Result {
		String status;
		String code;
		String error;
	}

	private static final class Row {
		Function function;
		volatile String status;
		String reason;
		String file;
		/** It timed out, and gets one more try with LONG_TIMEOUT. */
		volatile boolean slow;
	}

	/** What is left to decompile in an output folder. */
	private static final class Fill {
		Path out;
		/** Every function of the folder's functions.tsv, main first, then named functions, then the rest. */
		List<Row> rows;
		/** The rows not decompiled yet. */
		List<Row> todo;
		final AtomicInteger next = new AtomicInteger();
		/** Rows that were being decompiled when the workers had to stop. */
		final Queue<Row> back = new ConcurrentLinkedQueue<>();
		/** The workers' jobs, and what interrupts each of them. */
		List<Future<?>> running = new ArrayList<>();
		final Queue<TaskMonitor> monitors = new ConcurrentLinkedQueue<>();
		/** Rows to try again, and what interrupts those tries: nobody waits ten minutes for one. */
		final Queue<Row> again = new ConcurrentLinkedQueue<>();
		final Set<TaskMonitor> longOnes = ConcurrentHashMap.newKeySet();
		volatile boolean stop;
		/** When the folder's index was last written. */
		long saved = System.currentTimeMillis();
		/** The workers stop at this time unless another call comes. */
		volatile long until;

		Row take() {
			if (stop || System.currentTimeMillis() > until) {
				return null;
			}
			Row row = back.poll();
			if (row != null) {
				return row;
			}
			int i = next.getAndIncrement();
			return i < todo.size() ? todo.get(i) : again.poll();
		}
	}

	/**
	 * Decompiler processes working side by side: each serves one thread at a time. They read
	 * their own copies of the program: everything that reads a program takes turns on its one
	 * lock, so with a shared program most workers would wait (on a program of 130,000
	 * functions, 16 workers were twice as fast with copies).
	 */
	private final class Workers {
		final int count;
		final ExecutorService pool;
		final BlockingQueue<DecompInterface> free;
		final List<DecompInterface> all = new ArrayList<>();
		final List<Program> copies;

		Workers(int count) {
			this.count = count;
			free = new ArrayBlockingQueue<>(count);
			copies = openCopies(count);
			for (int i = 0; i < count; i++) {
				DecompInterface d = newDecompiler(copies.isEmpty() ? program : copies.get(i % copies.size()));
				all.add(d);
				free.add(d);
			}
			pool = Executors.newFixedThreadPool(count, r -> {
				Thread t = new Thread(r, "Decompilator worker");
				t.setDaemon(true);
				return t;
			});
		}

		/** Start the job once in every worker. */
		List<Future<?>> start(Job job) {
			List<Future<?>> running = new ArrayList<>();
			for (int i = 0; i < count; i++) {
				running.add(pool.submit(() -> {
					DecompInterface d = free.take();
					try {
						job.run(d);
					}
					finally {
						free.add(d);
					}
					return null;
				}));
			}
			return running;
		}

		/** Run the job once in every worker, telling "tick" about twice a second until all are done. */
		void run(Job job, Runnable tick) throws Exception {
			for (Future<?> f : start(job)) {
				for (;;) {
					try {
						f.get(500, TimeUnit.MILLISECONDS);
						break;
					}
					catch (TimeoutException e) {
						tick.run();
					}
				}
			}
			tick.run();
		}

		void dispose() {
			pool.shutdownNow();
			for (DecompInterface d : all) {
				d.dispose();
			}
			for (Program p : copies) {
				p.release(DecompilatorBridge.this);
			}
		}
	}

	/** Up to `count` more copies of the saved program, as many as there is memory for; none when that fails. */
	private List<Program> openCopies(int count) {
		List<Program> copies = new ArrayList<>();
		long room = Runtime.getRuntime().maxMemory() / (512L << 20);
		if (Math.min(count, room) < 2) {
			return copies;
		}
		try {
			for (int i = 0; i < count && i < room; i++) {
				Program p = (Program) program.getDomainFile().getReadOnlyDomainObject(this, DomainFile.DEFAULT_VERSION, monitor);
				copies.add(p);
				if (!renamed.isEmpty()) {
					int tx = p.startTransaction("Decompilator: renames");
					try {
						for (Map.Entry<Address, String> e : renamed.entrySet()) {
							p.getFunctionManager().getFunctionAt(e.getKey()).setName(e.getValue(), SourceType.USER_DEFINED);
						}
					}
					finally {
						p.endTransaction(tx, true);
					}
				}
			}
		}
		catch (Exception e) {
			emit("#DCB-NOTE\tthe workers share one program: " + ascii(oneLine(String.valueOf(e))));
			for (Program p : copies) {
				p.release(this);
			}
			copies.clear();
		}
		return copies;
	}

	/** The function in the copy of the program that this decompiler reads. */
	private static Function in(DecompInterface d, Function f) {
		Program p = d.getProgram();
		Function g = p == null || p == f.getProgram() ? null : p.getFunctionManager().getFunctionAt(f.getEntryPoint());
		return g != null ? g : f;
	}

	private interface Job {
		void run(DecompInterface d) throws Exception;
	}

	private Workers workers(int count) {
		if (workers != null && workers.count != count) {
			stopWorkers();
		}
		if (workers == null) {
			workers = new Workers(count);
		}
		return workers;
	}

	private void stopWorkers() {
		if (workers != null) {
			workers.dispose();
			workers = null;
		}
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
			stopFilling(true);
			stopWorkers();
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
					text(a, 3), text(a, 4), number(a, 5, 1, 1, MAX_WORKERS));
			case "fill":
				return fill(Paths.get(text(a, 0)), number(a, 1, 5, 1, 3600), number(a, 2, 60, 1, 3600),
					number(a, 3, 1, 1, MAX_WORKERS));
			case "fillsave":
				return fillSave(Paths.get(text(a, 0)));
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
		decompiler = newDecompiler(program);
	}

	private DecompInterface newDecompiler(Program from) {
		DecompInterface d = new DecompInterface();
		DecompileOptions options = new DecompileOptions();
		options.grabFromProgram(from);
		d.setOptions(options);
		d.toggleCCode(true);
		d.toggleSyntaxTree(false);
		d.setSimplificationStyle("decompile");
		if (!d.openProgram(from)) {
			emit("#DCB-NOTE\tthe decompiler did not start: " + ascii(oneLine(d.getLastMessage())));
		}
		return d;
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
		if (byName == null) {
			byFullName = new HashMap<>();
			byName = new HashMap<>();
			for (Function f : functions) {
				byFullName.merge(f.getName(true), f, DecompilatorBridge::notThunk);
				byName.merge(f.getName(), f, DecompilatorBridge::notThunk);
			}
		}
		Function full = byFullName.get(t);
		Function simple = byName.get(t);
		if (full != null && !full.isThunk()) {
			return full;
		}
		if (simple != null && !simple.isThunk()) {
			return simple;
		}
		if (full != null || simple != null) {
			return full != null ? full : simple;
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

	/** The first of two functions with one name, unless only the second has a body of its own. */
	private static Function notThunk(Function first, Function second) {
		return first.isThunk() && !second.isThunk() ? second : first;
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
					Function tf = f.getProgram().getFunctionManager().getFunctionAt(t);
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
		if (calledBy != null) {
			out.addAll(calledBy.getOrDefault(f, Collections.emptySet()));
			for (Function t : thunksOf.getOrDefault(f, Collections.emptyList())) {
				out.addAll(calledBy.getOrDefault(t, Collections.emptySet()));
			}
			return out;
		}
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
		if (calledFrom != null) {
			return calledFrom.getOrDefault(f, Collections.emptySet());
		}
		return readCallees(f);
	}

	/**
	 * Read who calls whom once for the whole program. An export needs it twice for every
	 * function (the file's header and callgraph.txt), and asking Ghidra each time took most
	 * of the export of a large program.
	 */
	private void readCallGraph() {
		Map<Function, Set<Function>> by = new HashMap<>();
		Map<Function, Set<Function>> from = new HashMap<>();
		Map<Function, List<Function>> thunks = new HashMap<>();
		for (Function f : functions) {
			Set<Function> called = new HashSet<>();
			try {
				for (Function g : f.getCalledFunctions(monitor)) {
					called.add(withoutThunk(g));
					if (!f.isThunk()) {
						by.computeIfAbsent(g, k -> new HashSet<>()).add(f);
					}
				}
			}
			catch (Exception e) {
				// keep what was found
			}
			from.put(f, called);
			for (Function t = f; t.isThunk();) {
				t = t.getThunkedFunction(false);
				if (t == null) {
					break;
				}
				thunks.computeIfAbsent(t, k -> new ArrayList<>()).add(f);
			}
		}
		thunksOf = thunks;
		calledFrom = from;
		calledBy = by;
	}

	private void dropCallGraph() {
		calledBy = null;
		calledFrom = null;
		thunksOf = null;
	}

	private Set<Function> readCallees(Function f) {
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
		return decompileOne(decompiler, f, timeout, monitor);
	}

	private Result decompileOne(DecompInterface with, Function f, int timeout, TaskMonitor stopper) {
		Result r = new Result();
		try {
			DecompileResults res = with.decompileFunction(in(with, f), timeout, stopper);
			DecompiledFunction d = res != null ? res.getDecompiledFunction() : null;
			if (res != null && res.decompileCompleted() && d != null) {
				r.status = "ok";
				r.code = d.getC();
				return r;
			}
			if (res != null && res.isTimedOut()) {
				r.status = "timeout";
				r.error = TIMED_OUT + timeout + " s";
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
		return header(f) + FAILED + comment(r.error) + " */\n";
	}

	private String pendingText(Function f) {
		return header(f) + PENDING + f.getEntryPoint() + " */\n" +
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
		// The workers' copies would keep the old name: they are opened again by the next fill.
		stopFilling(true);
		stopWorkers();
		int tx = program.startTransaction("Decompilator: rename " + f.getName());
		try {
			f.setName(name, SourceType.USER_DEFINED);
		}
		finally {
			// Always commit: an aborted nested transaction would undo the caller's work too.
			program.endTransaction(tx, true);
		}
		renamed.put(f.getEntryPoint(), name);
		byName = null;
		byFullName = null;
		return describe(f);
	}

	// ---------------------------------------------------------------------------------
	// Export: the output folder
	// ---------------------------------------------------------------------------------

	private String export(String id, Path folder, int aheadSeconds, int timeout, String title, String notes,
			int count) throws Exception {
		stopFilling(true);
		Path out = folder.toAbsolutePath().normalize();
		Files.createDirectories(out.resolve("functions"));
		Function primary = choosePrimary();
		readCallGraph();
		try {
			List<Row> rows = new ArrayList<>();
			for (Function f : inOrder(primary)) {
				Row row = new Row();
				row.function = f;
				row.file = files.get(f.getEntryPoint());
				rows.add(row);
			}
			// The folder is new and nobody reads it yet, so files are written in place.
			Set<Path> made = ConcurrentHashMap.newKeySet();
			AtomicInteger next = new AtomicInteger();
			AtomicInteger done = new AtomicInteger();
			long deadline = System.currentTimeMillis() + aheadSeconds * 1000L;
			workers(count).run(d -> {
				for (int i; (i = next.getAndIncrement()) < rows.size();) {
					Row row = rows.get(i);
					Function f = row.function;
					String text;
					if (f == primary || System.currentTimeMillis() < deadline) {
						Result r = decompileOne(d, f, timeout, monitor);
						row.reason = r.error;
						text = fileText(f, r);
						row.status = r.status;
					}
					else {
						text = pendingText(f);
						row.status = "pending";
					}
					writeNew(out, row.file, text, made);
					done.incrementAndGet();
				}
			}, () -> emit("#DCB-PROGRESS\t" + id + "\t" + done.get() + "\t" + rows.size()));

			String primaryFile = primary == null ? null : files.get(primary.getEntryPoint());
			writeIndex(out, rows, title, notes, primaryFile);
			writeStrings(out.resolve("strings.txt"));
			writeImports(out.resolve("imports.txt"));
			writeExports(out.resolve("exports.txt"));
			writeSections(out.resolve("sections.txt"));
			writeCallGraph(out.resolve("callgraph.txt"));
			return summary(rows, primaryFile);
		}
		finally {
			stopWorkers();
			dropCallGraph();
		}
	}

	/** main first, then functions with real names, then the rest, each in address order. */
	private List<Function> inOrder(Function primary) {
		List<Function> order = new ArrayList<>(functions.size());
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
		return order;
	}

	private static int count(List<Row> rows, String status) {
		int n = 0;
		for (Row r : rows) {
			if (status.equals(r.status)) {
				n++;
			}
		}
		return n;
	}

	private static String summary(List<Row> rows, String primaryFile) {
		int ok = count(rows, "ok");
		int pending = count(rows, "pending");
		return obj(
			"total", Integer.toString(rows.size()),
			"decompiled", Integer.toString(ok),
			"failed", Integer.toString(rows.size() - ok - pending),
			"pending", Integer.toString(pending),
			"retrying", Long.toString(rows.stream().filter(r -> r.slow).count()),
			"primary", primaryFile == null ? "null" : q(primaryFile));
	}

	// ---------------------------------------------------------------------------------
	// Fill: decompile the functions an export left pending
	// ---------------------------------------------------------------------------------

	private String fill(Path folder, int seconds, int timeout, int count) throws Exception {
		Path out = folder.toAbsolutePath().normalize();
		if (fill == null || !fill.out.equals(out)) {
			stopFilling(true);
			fill = openFill(out);
		}
		Fill work = fill;
		long deadline = System.currentTimeMillis() + seconds * 1000L;
		work.until = deadline + 30_000;
		if (work.running.stream().allMatch(Future::isDone)) {
			work.running = workers(count).start(d -> {
				TaskMonitor stopper = new TaskMonitorAdapter(true);
				work.monitors.add(stopper);
				for (Row row; (row = work.take()) != null;) {
					try {
						fillOne(d, work, row, timeout, stopper);
					}
					catch (Throwable e) {
						row.reason = oneLine(String.valueOf(e));
						row.status = "failed";
						row.slow = false;
					}
				}
			});
		}
		for (Future<?> f : work.running) {
			try {
				f.get(Math.max(1, deadline - System.currentTimeMillis()), TimeUnit.MILLISECONDS);
			}
			catch (TimeoutException e) {
				break; // the workers go on until the next call
			}
		}
		if (System.currentTimeMillis() - work.saved > SAVE_EVERY_MS) {
			saveIndex(work);
		}
		return summary(work.rows, null);
	}

	/** Stop the workers of a fill: at once, or when each has finished its function (but not a long second try). */
	private void stopFilling(boolean atOnce) {
		Fill work = fill;
		if (work == null) {
			return;
		}
		work.stop = true;
		if (atOnce) {
			work.monitors.forEach(TaskMonitor::cancel);
		}
		work.longOnes.forEach(TaskMonitor::cancel);
		for (Future<?> f : work.running) {
			try {
				f.get();
			}
			catch (Exception e) {
				// it is not running any more, which is what counts
			}
		}
		work.running = new ArrayList<>();
		work.monitors.clear();
		work.stop = false;
	}

	private void fillOne(DecompInterface d, Fill work, Row row, int timeout, TaskMonitor stopper) throws IOException {
		Path out = work.out;
		if (row.slow) {
			tryAgain(d, work, row, stopper);
			return;
		}
		// A function opened in the editor meanwhile (or before a crash) has its code already.
		Path file = out.resolve(row.file).normalize();
		if (file.startsWith(out) && Files.isRegularFile(file)) {
			String text = new String(Files.readAllBytes(file), StandardCharsets.UTF_8);
			if (!text.contains(PENDING)) {
				if (!text.contains(FAILED)) {
					row.status = "ok";
				}
				else if (text.contains(TIMED_OUT)) {
					row.slow = true;
					row.status = "timeout";
					work.again.add(row);
				}
				else {
					row.status = "failed";
				}
				return;
			}
		}
		Function f = in(d, row.function);
		Result r = decompileOne(d, f, timeout, stopper);
		if (stopper.isCancelled() && !"ok".equals(r.status)) {
			work.back.add(row);
			return;
		}
		write(out, row.file, fileText(f, r));
		row.reason = r.error;
		row.slow = "timeout".equals(r.status);
		row.status = r.status;
		if (row.slow) {
			work.again.add(row);
		}
	}

	private void tryAgain(DecompInterface d, Fill work, Row row, TaskMonitor stopper) throws IOException {
		work.longOnes.add(stopper);
		try {
			if (work.stop) {
				work.again.add(row);
				return;
			}
			Function f = in(d, row.function);
			Result r = decompileOne(d, f, LONG_TIMEOUT, stopper);
			if (stopper.isCancelled() && !"ok".equals(r.status)) {
				work.again.add(row);
				return;
			}
			write(work.out, row.file, fileText(f, r));
			row.reason = r.error;
			row.status = r.status;
			row.slow = false;
		}
		finally {
			work.longOnes.remove(stopper);
		}
	}

	/** Read an output folder's functions.tsv: the files keep their names even if a function was renamed since. */
	private Fill openFill(Path out) throws IOException {
		Map<String, String[]> saved = new HashMap<>();
		for (String line : Files.readAllLines(out.resolve("functions.tsv"), StandardCharsets.UTF_8)) {
			String[] c = line.split("\t", -1);
			if (c.length >= 6 && !c[1].equals("address")) {
				saved.put(c[1], c);
			}
		}
		Fill f = new Fill();
		f.out = out;
		f.rows = new ArrayList<>();
		f.todo = new ArrayList<>();
		for (Function fn : inOrder(choosePrimary())) {
			String[] c = saved.get(fn.getEntryPoint().toString());
			if (c == null) {
				continue;
			}
			Row row = new Row();
			row.function = fn;
			row.status = c[3];
			row.file = c[4];
			row.reason = c[5].isEmpty() ? null : c[5];
			f.rows.add(row);
			if ("pending".equals(row.status)) {
				f.todo.add(row);
			}
			else if ("timeout".equals(row.status)) {
				row.slow = true;
				f.again.add(row);
			}
		}
		return f;
	}

	private String fillSave(Path folder) throws IOException {
		Path out = folder.toAbsolutePath().normalize();
		Fill work = fill != null && fill.out.equals(out) ? fill : openFill(out);
		stopFilling(false);
		fill = null;
		stopWorkers();
		saveIndex(work);
		return summary(work.rows, null);
	}

	private void saveIndex(Fill work) throws IOException {
		Path out = work.out;
		// Keep the top of index.md (title, notes); its counts and its table are new.
		String index = new String(Files.readAllBytes(out.resolve("index.md")), StandardCharsets.UTF_8);
		int table = index.indexOf(TABLE_HEAD);
		int counts = index.indexOf("\n- Functions: ");
		if (table > 0 && counts > 0 && counts < table) {
			int end = index.indexOf('\n', counts + 1);
			String head = index.substring(0, counts + 1) + countsLine(work.rows) + index.substring(end, table);
			writeTables(out, work.rows, head);
		}
		work.saved = System.currentTimeMillis();
	}

	private static boolean named(Function f) {
		Symbol s = f.getSymbol();
		return !f.isThunk() && s != null && s.getSource() != SourceType.DEFAULT;
	}

	private static final String TABLE_HEAD = "| Function | Address | Size | Status | File |\n|---|---|---:|---|---|\n";

	private static String countsLine(List<Row> rows) {
		int ok = count(rows, "ok");
		int pending = count(rows, "pending");
		return "- Functions: " + rows.size() + "; decompiled: " + ok + ", failed or timed out: " +
			(rows.size() - ok - pending) + ", decompiled when opened: " + pending;
	}

	private void writeIndex(Path out, List<Row> rows, String title, String notes, String primaryFile)
			throws IOException {
		StringBuilder md = new StringBuilder();
		md.append("# ").append(markdown(title.isEmpty() ? program.getName() : title)).append("\n\n");
		md.append("- Language: ").append(program.getLanguageID()).append("\n");
		md.append("- Compiler: ").append(program.getCompilerSpec().getCompilerSpecID()).append("\n");
		md.append("- Executable format: ").append(markdown(String.valueOf(program.getExecutableFormat()))).append("\n");
		md.append("- Image base: ").append(program.getImageBase()).append("\n");
		md.append(countsLine(rows)).append("\n");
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
		if (rows.size() > MAX_INDEX_ROWS) {
			md.append("This table has the first ").append(MAX_INDEX_ROWS).append(" functions, those with names first; ");
			md.append("[functions.tsv](functions.tsv) has all ").append(rows.size()).append(".\n\n");
		}
		writeTables(out, rows, md.toString());
	}

	/** index.md (the given top, then the table) and functions.tsv, both in address order. */
	private void writeTables(Path out, List<Row> rows, String top) throws IOException {
		StringBuilder md = new StringBuilder(top).append(TABLE_HEAD);
		for (Row r : byAddress(rows.subList(0, Math.min(rows.size(), MAX_INDEX_ROWS)))) {
			md.append("| ").append(markdown(r.function.getName(true))).append(" | ").append(r.function.getEntryPoint());
			md.append(" | ").append(r.function.getBody().getNumAddresses());
			md.append(" | ").append(r.status).append(r.reason != null ? ": " + markdown(r.reason) : "");
			md.append(" | [").append(markdown(r.file.substring(r.file.lastIndexOf('/') + 1))).append("](").append(r.file);
			md.append(") |\n");
		}
		StringBuilder tsv = new StringBuilder("name\taddress\tsize\tstatus\tfile\treason\tnamespace\n");
		for (Row r : byAddress(rows)) {
			Function f = r.function;
			tsv.append(tab(f.getName(true))).append('\t').append(f.getEntryPoint()).append('\t');
			tsv.append(f.getBody().getNumAddresses()).append('\t');
			tsv.append(r.status).append('\t').append(r.file).append('\t');
			tsv.append(r.reason == null ? "" : tab(r.reason)).append('\t');
			tsv.append(tab(String.join("::", namespaces(f)))).append('\n');
		}
		write(out, "index.md", md.toString());
		write(out, "functions.tsv", tsv.toString());
	}

	private static List<Row> byAddress(List<Row> rows) {
		List<Row> list = new ArrayList<>(rows);
		list.sort((x, y) -> x.function.getEntryPoint().compareTo(y.function.getEntryPoint()));
		return list;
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

	/** Write a new file in an output folder that nobody reads yet. */
	private static void writeNew(Path out, String relative, String text, Set<Path> made) throws IOException {
		Path target = out.resolve(relative).normalize();
		if (!target.startsWith(out)) {
			throw new IOException("refusing to write outside the output folder: " + relative);
		}
		if (made.add(target.getParent())) {
			Files.createDirectories(target.getParent());
		}
		else if (!Files.isDirectory(target.getParent())) {
			Files.createDirectories(target.getParent()); // another worker is just making it
		}
		Files.write(target, text.getBytes(StandardCharsets.UTF_8));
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
