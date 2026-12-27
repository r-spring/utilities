// Decompilator-RS: .NET NativeAOT / ReadyToRun (RTR) recovery script for Ghidra 11.x & 12.x.
//
// Scans initialized program memory blocks (prioritizing PE .rdata/.text, ELF .rodata/.text,
// and Mach-O __TEXT/__DATA) for .NET ReadyToRun / NativeAOT headers ("RTR\0", 0x00525452).
// Parses header version, flags, and section tables (both standard CoreCLR R2R 12-byte
// sections and NativeAOT ModuleInfoRow entries), labels and bookmarks discovered sections
// non-destructively, recovers readable method/type seed labels where present, optionally
// writes an ApplySeeds.java-compatible TSV seed file, and emits a structured #DCB-NATIVEAOT
// JSON summary line.
//
// Usage (headless):
//   analyzeHeadless <projectDir> <projectName> -process <program> \
//     -scriptPath <ghidraDir> -postScript NativeAotRecover.java [<out_seeds.tsv>]
//
// @category Decompilator

import java.io.BufferedWriter;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.address.AddressSpace;
import ghidra.program.model.listing.BookmarkManager;
import ghidra.program.model.listing.BookmarkType;
import ghidra.program.model.listing.Function;
import ghidra.program.model.mem.Memory;
import ghidra.program.model.mem.MemoryBlock;
import ghidra.program.model.symbol.Namespace;
import ghidra.program.model.symbol.Reference;
import ghidra.program.model.symbol.ReferenceIterator;
import ghidra.program.model.symbol.SourceType;
import ghidra.program.model.symbol.Symbol;
import ghidra.program.model.symbol.SymbolTable;

public class NativeAotRecover extends GhidraScript {

	private static final byte[] RTR_MAGIC = new byte[] { 'R', 'T', 'R', 0 };
	private static final int RTR_SIGNATURE = 0x00525452;
	private static final int MAX_HEADER_CANDIDATES = 128;
	private static final int MAX_SECTIONS_PER_HEADER = 256;
	private static final int MAX_SECTION_SCAN_BYTES = 262_144;
	private static final int MAX_RUNTIME_FUNCTIONS = 4096;
	private static final int MAX_SEEDS = 4096;
	private static final int MAX_SEED_NAME_LEN = 200;

	private static final int SEC_COMPILER_IDENTIFIER = 100;
	private static final int SEC_RUNTIME_FUNCTIONS = 102;
	private static final int SEC_METHODDEF_ENTRYPOINTS = 103;
	private static final int SEC_AVAILABLE_TYPES_LEGACY = 107;
	private static final int SEC_AVAILABLE_TYPES = 108;
	private static final int SEC_INSTANCE_METHOD_ENTRYPOINTS = 109;
	private static final int SEC_EXTERNAL_TYPE_MAPS_R2R = 124;
	private static final int SEC_STRING_TABLE = 200;
	private static final int SEC_DEHYDRATED_DATA = 207;
	private static final int SEC_NATIVE_LAYOUT_INFO = 301;
	private static final int SEC_EXTERNAL_TYPE_MAPS_AOT = 316;
	private static final int SEC_EMBEDDED_METADATA = 319;

	private static final Map<Integer, String> SECTION_NAMES = buildSectionNames();

	private static final Set<String> PRIORITY_BLOCKS = new HashSet<>(Arrays.asList(
		".rdata", ".text", ".rodata", ".data", ".data.rel.ro",
		"__text", "__const", "__data", "__cstring", "__rdata"
	));

	private static final class SectionInfo {
		final int typeId;
		final String typeName;
		final Address address;
		final long size;

		SectionInfo(int typeId, String typeName, Address address, long size) {
			this.typeId = typeId;
			this.typeName = typeName;
			this.address = address;
			this.size = size;
		}
	}

	private static final class HeaderInfo {
		final Address address;
		final String blockName;
		final String layout;
		final int majorVersion;
		final int minorVersion;
		final long flags;
		final int declaredSections;
		String compilerId;
		final List<SectionInfo> sections = new ArrayList<>();

		HeaderInfo(Address address, String blockName, String layout,
				int majorVersion, int minorVersion, long flags, int declaredSections) {
			this.address = address;
			this.blockName = blockName;
			this.layout = layout;
			this.majorVersion = majorVersion;
			this.minorVersion = minorVersion;
			this.flags = flags;
			this.declaredSections = declaredSections;
		}
	}

	private static final class SeedEntry {
		final Address address;
		final String name;
		final String namespace;

		SeedEntry(Address address, String name, String namespace) {
			this.address = address;
			this.name = name;
			this.namespace = namespace;
		}
	}

	@Override
	protected void run() throws Exception {
		String[] args = getScriptArgs();
		Path outSeedPath = null;
		if (args != null && args.length > 0 && args[0] != null && !args[0].trim().isEmpty()) {
			outSeedPath = new File(args[0].trim()).toPath();
		}

		if (currentProgram == null) {
			emitSummary(new ArrayList<>(), 0, 0, 0, outSeedPath);
			println("NativeAotRecover: no active program loaded.");
			return;
		}

		Memory memory = currentProgram.getMemory();
		Address imageBase = currentProgram.getImageBase();
		int pointerSize = Math.max(4, currentProgram.getDefaultPointerSize());

		List<HeaderInfo> headers = findReadyToRunHeaders(memory, imageBase, pointerSize);
		if (headers.isEmpty()) {
			if (outSeedPath != null) {
				writeSeedTsv(outSeedPath, new ArrayList<>(), headers);
			}
			emitSummary(headers, 0, 0, 0, outSeedPath);
			println("NativeAotRecover: no .NET NativeAOT / ReadyToRun (RTR\\0) header found.");
			return;
		}

		List<SeedEntry> seeds = new ArrayList<>();
		Set<String> seenSeedKeys = new HashSet<>();
		for (HeaderInfo header : headers) {
			if (monitor.isCancelled()) {
				break;
			}
			extractHeaderMetadataAndSeeds(memory, imageBase, header, seeds, seenSeedKeys);
		}

		int labelsApplied = 0;
		int bookmarksApplied = 0;
		int tx = currentProgram.startTransaction("Decompilator: NativeAotRecover");
		boolean commit = false;
		try {
			SymbolTable symbolTable = currentProgram.getSymbolTable();
			BookmarkManager bookmarks = currentProgram.getBookmarkManager();

			for (int hi = 0; hi < headers.size(); hi++) {
				if (monitor.isCancelled()) {
					break;
				}
				HeaderInfo h = headers.get(hi);
				String headerLabel = headers.size() == 1
					? "RTR_Header"
					: "RTR_Header_" + hi;
				Namespace rtrNs = ensureNamespace(symbolTable, "NativeAOT");
				if (applyNonDestructiveLabel(symbolTable, h.address, headerLabel, rtrNs)) {
					labelsApplied++;
				}
				String hdrComment = String.format(
					Locale.ROOT,
					"%s header v%d.%d (flags=0x%08x, sections=%d%s)",
					h.layout,
					h.majorVersion,
					h.minorVersion,
					h.flags,
					h.sections.size(),
					h.compilerId != null ? ", compiler=" + h.compilerId : "");
				bookmarks.setBookmark(h.address, BookmarkType.ANALYSIS, "NativeAOT", hdrComment);
				bookmarksApplied++;

				Namespace secNs = ensureNamespace(symbolTable, "NativeAOT/Sections");
				for (SectionInfo sec : h.sections) {
					if (sec.address == null || !memory.contains(sec.address)) {
						continue;
					}
					String secLabel = sanitizeSymbol("RTR_" + sec.typeName);
					if (applyNonDestructiveLabel(symbolTable, sec.address, secLabel, secNs)) {
						labelsApplied++;
					}
					String secComment = String.format(
						Locale.ROOT,
						"RTR section %s (id=%d, size=0x%x)",
						sec.typeName,
						sec.typeId,
						sec.size);
					bookmarks.setBookmark(sec.address, BookmarkType.ANALYSIS, "NativeAOT", secComment);
					bookmarksApplied++;
				}
			}

			for (SeedEntry seed : seeds) {
				if (monitor.isCancelled()) {
					break;
				}
				if (seed.address == null || !memory.contains(seed.address)) {
					continue;
				}
				Namespace ns = ensureNamespace(symbolTable, seed.namespace);
				if (applyNonDestructiveLabel(symbolTable, seed.address, seed.name, ns)) {
					labelsApplied++;
				}
			}
			commit = true;
		}
		finally {
			currentProgram.endTransaction(tx, commit);
		}

		if (outSeedPath != null) {
			writeSeedTsv(outSeedPath, seeds, headers);
		}

		emitSummary(headers, seeds.size(), labelsApplied, bookmarksApplied, outSeedPath);
		println(String.format(
			Locale.ROOT,
			"NativeAotRecover: %d header(s), %d section(s), %d seed(s), %d label(s), %d bookmark(s).",
			headers.size(),
			countSections(headers),
			seeds.size(),
			labelsApplied,
			bookmarksApplied));
	}

	private List<HeaderInfo> findReadyToRunHeaders(Memory memory, Address imageBase, int pointerSize) {
		List<MemoryBlock> blocks = new ArrayList<>();
		for (MemoryBlock block : memory.getBlocks()) {
			if (block != null && block.isInitialized() && !block.isOverlay() && block.getSize() >= 16) {
				blocks.add(block);
			}
		}
		blocks.sort(Comparator.comparingInt(NativeAotRecover::blockPriority));

		List<HeaderInfo> found = new ArrayList<>();
		Set<Address> seenAddrs = new HashSet<>();
		int candidatesChecked = 0;

		for (MemoryBlock block : blocks) {
			if (monitor.isCancelled() || candidatesChecked >= MAX_HEADER_CANDIDATES) {
				break;
			}
			Address cursor = block.getStart();
			Address blockEnd = block.getEnd();

			while (cursor != null && cursor.compareTo(blockEnd) <= 0
					&& candidatesChecked < MAX_HEADER_CANDIDATES) {
				if (monitor.isCancelled()) {
					break;
				}
				Address hit = memory.findBytes(cursor, blockEnd, RTR_MAGIC, null, true, monitor);
				if (hit == null) {
					break;
				}
				candidatesChecked++;
				if (seenAddrs.add(hit)) {
					HeaderInfo parsed = tryParseHeaderAt(memory, imageBase, pointerSize, block, hit);
					if (parsed != null) {
						found.add(parsed);
					}
				}
				try {
					cursor = hit.add(4);
				}
				catch (Exception e) {
					break;
				}
			}
		}
		return found;
	}

	private HeaderInfo tryParseHeaderAt(Memory memory, Address imageBase, int pointerSize,
			MemoryBlock block, Address at) {
		byte[] hdr = new byte[16];
		if (!readExact(memory, at, hdr)) {
			return null;
		}
		int sig = readIntLe(hdr, 0);
		if (sig != RTR_SIGNATURE) {
			return null;
		}
		int major = readUShortLe(hdr, 4);
		int minor = readUShortLe(hdr, 6);
		if (major < 1 || major > 64 || minor > 64) {
			return null;
		}
		long flags = readUIntLe(hdr, 8);
		int rawSectionWord = readIntLe(hdr, 12);

		int aotCount = rawSectionWord & 0xFFFF;
		int entrySize = (rawSectionWord >>> 16) & 0xFF;
		int entryType = (rawSectionWord >>> 24) & 0xFF;

		// NativeAOT ReadyToRunHeader encodes (u16 numberOfSections, u8 entrySize, u8 entryType).
		if (entrySize >= 12 && entrySize <= 32 && (entryType == 0 || entryType == 1)
				&& aotCount >= 1 && aotCount <= MAX_SECTIONS_PER_HEADER) {
			HeaderInfo aot = parseNativeAotSections(
				memory, imageBase, pointerSize, block, at,
				major, minor, flags, aotCount, entrySize);
			if (aot != null) {
				return aot;
			}
		}

		// Standard CoreCLR ReadyToRunHeader encodes u32 numberOfSections with 12-byte entries.
		if (rawSectionWord >= 1 && rawSectionWord <= MAX_SECTIONS_PER_HEADER) {
			return parseStandardR2RSections(
				memory, imageBase, block, at, major, minor, flags, rawSectionWord);
		}
		return null;
	}

	private HeaderInfo parseStandardR2RSections(Memory memory, Address imageBase, MemoryBlock block,
			Address at, int major, int minor, long flags, int numSections) {
		Address tableStart;
		try {
			tableStart = at.add(16);
		}
		catch (Exception e) {
			return null;
		}
		int tableBytes = numSections * 12;
		byte[] raw = new byte[tableBytes];
		if (!readExact(memory, tableStart, raw)) {
			return null;
		}

		HeaderInfo info = new HeaderInfo(
			at, block.getName(), "readytorun", major, minor, flags, numSections);
		int knownTypes = 0;
		int validSpans = 0;

		for (int i = 0; i < numSections; i++) {
			int base = i * 12;
			int typeId = readIntLe(raw, base);
			long rva = readUIntLe(raw, base + 4);
			long size = readUIntLe(raw, base + 8);
			if (typeId < 0 || typeId > 10_000) {
				return null;
			}
			if (SECTION_NAMES.containsKey(typeId) || (typeId >= 100 && typeId <= 399)) {
				knownTypes++;
			}
			Address secAddr = resolveRvaOrAddress(memory, imageBase, rva);
			if (secAddr != null) {
				validSpans++;
			}
			info.sections.add(new SectionInfo(typeId, sectionTypeName(typeId), secAddr, size));
		}

		if (knownTypes == 0 || validSpans == 0) {
			return null;
		}
		return info;
	}

	private HeaderInfo parseNativeAotSections(Memory memory, Address imageBase, int pointerSize,
			MemoryBlock block, Address at, int major, int minor, long flags,
			int numSections, int entrySize) {
		Address tableStart;
		try {
			tableStart = at.add(16);
		}
		catch (Exception e) {
			return null;
		}
		int tableBytes = numSections * entrySize;
		byte[] raw = new byte[tableBytes];
		if (!readExact(memory, tableStart, raw)) {
			return null;
		}

		HeaderInfo info = new HeaderInfo(
			at, block.getName(), "nativeaot", major, minor, flags, numSections);
		AddressSpace defaultSpace = currentProgram.getAddressFactory().getDefaultAddressSpace();
		int knownTypes = 0;
		int validSpans = 0;

		for (int i = 0; i < numSections; i++) {
			int base = i * entrySize;
			int typeId = readIntLe(raw, base);
			if (typeId < 0 || typeId > 10_000) {
				return null;
			}
			if (SECTION_NAMES.containsKey(typeId) || (typeId >= 100 && typeId <= 399)) {
				knownTypes++;
			}

			long startVal;
			long endVal;
			if (entrySize >= 24 && pointerSize == 8) {
				// ModuleInfoRow64: int32 SectionId, int32 Flags, uint64 Start, uint64 End
				startVal = readLongLe(raw, base + 8);
				endVal = readLongLe(raw, base + 16);
			}
			else if (entrySize >= 16) {
				// ModuleInfoRow32: int32 SectionId, int32 Flags, uint32 Start, uint32 End
				startVal = readUIntLe(raw, base + 8);
				endVal = readUIntLe(raw, base + 12);
			}
			else {
				// Compact 12-byte row: int32 SectionId, uint32 StartRva, uint32 Size
				long rva = readUIntLe(raw, base + 4);
				long size = readUIntLe(raw, base + 8);
				Address secAddr = resolveRvaOrAddress(memory, imageBase, rva);
				if (secAddr != null) {
					validSpans++;
				}
				info.sections.add(new SectionInfo(typeId, sectionTypeName(typeId), secAddr, size));
				continue;
			}

			Address secAddr = null;
			long size = 0L;
			if (startVal != 0L) {
				secAddr = toMemoryAddress(memory, defaultSpace, startVal);
				if (secAddr == null && startVal > 0 && startVal < 0x4000_0000L) {
					secAddr = resolveRvaOrAddress(memory, imageBase, startVal);
				}
				if (endVal >= startVal) {
					size = endVal - startVal;
				}
			}
			if (secAddr != null) {
				validSpans++;
			}
			info.sections.add(new SectionInfo(typeId, sectionTypeName(typeId), secAddr, size));
		}

		if (knownTypes == 0 || validSpans == 0) {
			return null;
		}
		return info;
	}

	private void extractHeaderMetadataAndSeeds(Memory memory, Address imageBase, HeaderInfo header,
			List<SeedEntry> seeds, Set<String> seenSeedKeys) {
		for (SectionInfo sec : header.sections) {
			if (monitor.isCancelled() || seeds.size() >= MAX_SEEDS) {
				break;
			}
			if (sec.address == null || !memory.contains(sec.address)) {
				continue;
			}

			if (sec.typeId == SEC_COMPILER_IDENTIFIER && sec.size > 0) {
				String cid = readAsciiString(memory, sec.address, (int) Math.min(sec.size, 256L));
				if (!cid.isEmpty()) {
					header.compilerId = cid;
				}
				continue;
			}

			if (sec.typeId == SEC_RUNTIME_FUNCTIONS && sec.size >= 12) {
				recoverRuntimeFunctions(memory, imageBase, sec, seeds, seenSeedKeys);
				continue;
			}

			if (isMetadataOrTypeSection(sec.typeId) && sec.size > 0) {
				recoverReadableSymbolsFromSection(memory, sec, seeds, seenSeedKeys);
			}
		}
	}

	private void recoverRuntimeFunctions(Memory memory, Address imageBase, SectionInfo sec,
			List<SeedEntry> seeds, Set<String> seenSeedKeys) {
		long entryCount = Math.min(sec.size / 12L, MAX_RUNTIME_FUNCTIONS);
		int readLen = (int) Math.min(entryCount * 12L, MAX_SECTION_SCAN_BYTES);
		byte[] buf = new byte[readLen];
		if (!readExact(memory, sec.address, buf)) {
			return;
		}

		int count = readLen / 12;
		for (int i = 0; i < count && seeds.size() < MAX_SEEDS; i++) {
			long beginRva = readUIntLe(buf, i * 12);
			long endRva = readUIntLe(buf, i * 12 + 4);
			if (beginRva == 0L || (endRva != 0L && endRva < beginRva)) {
				continue;
			}
			Address fnAddr = resolveRvaOrAddress(memory, imageBase, beginRva);
			if (fnAddr == null) {
				continue;
			}
			MemoryBlock blk = memory.getBlock(fnAddr);
			if (blk == null || !blk.isExecute()) {
				continue;
			}

			Function existing = currentProgram.getFunctionManager().getFunctionAt(fnAddr);
			String label;
			if (existing != null && !isDefaultFunctionName(existing.getName())) {
				label = sanitizeSymbol(existing.getName());
			}
			else {
				label = String.format(Locale.ROOT, "NativeAot_Func_%x", beginRva);
			}
			addSeed(seeds, seenSeedKeys, fnAddr, label, "NativeAOT/RuntimeFunctions");
		}
	}

	private void recoverReadableSymbolsFromSection(Memory memory, SectionInfo sec,
			List<SeedEntry> seeds, Set<String> seenSeedKeys) {
		int toRead = (int) Math.min(sec.size, MAX_SECTION_SCAN_BYTES);
		if (toRead < 6) {
			return;
		}
		byte[] buf = new byte[toRead];
		if (!readExact(memory, sec.address, buf)) {
			return;
		}

		int idx = 0;
		while (idx < buf.length && seeds.size() < MAX_SEEDS) {
			if (!isIdentStart(buf[idx])) {
				idx++;
				continue;
			}
			int start = idx;
			while (idx < buf.length && isManagedIdentChar(buf[idx]) && (idx - start) < MAX_SEED_NAME_LEN) {
				idx++;
			}
			int len = idx - start;
			if (len < 6) {
				continue;
			}
			String candidate = new String(buf, start, len, StandardCharsets.US_ASCII);
			if (!looksLikeManagedSymbol(candidate)) {
				continue;
			}

			Address strAddr;
			try {
				strAddr = sec.address.add(start);
			}
			catch (Exception e) {
				continue;
			}

			String[] split = splitNamespaceAndName(candidate, sec.typeName);
			Address targetAddr = findReferencingCodeAddress(memory, strAddr);
			if (targetAddr == null) {
				targetAddr = strAddr;
			}
			addSeed(seeds, seenSeedKeys, targetAddr, split[1], split[0]);
		}
	}

	private Address findReferencingCodeAddress(Memory memory, Address dataAddr) {
		ReferenceIterator refs = currentProgram.getReferenceManager().getReferencesTo(dataAddr);
		int checked = 0;
		while (refs.hasNext() && checked < 16) {
			Reference ref = refs.next();
			checked++;
			Address from = ref.getFromAddress();
			if (from == null) {
				continue;
			}
			MemoryBlock blk = memory.getBlock(from);
			if (blk != null && blk.isExecute()) {
				Function fn = currentProgram.getFunctionManager().getFunctionContaining(from);
				if (fn != null) {
					return fn.getEntryPoint();
				}
			}
		}
		return null;
	}

	private static boolean isMetadataOrTypeSection(int typeId) {
		return typeId == SEC_METHODDEF_ENTRYPOINTS
			|| typeId == SEC_AVAILABLE_TYPES_LEGACY
			|| typeId == SEC_AVAILABLE_TYPES
			|| typeId == SEC_INSTANCE_METHOD_ENTRYPOINTS
			|| typeId == SEC_EXTERNAL_TYPE_MAPS_R2R
			|| typeId == SEC_STRING_TABLE
			|| typeId == SEC_DEHYDRATED_DATA
			|| typeId == SEC_NATIVE_LAYOUT_INFO
			|| typeId == SEC_EXTERNAL_TYPE_MAPS_AOT
			|| typeId == SEC_EMBEDDED_METADATA;
	}

	private static boolean looksLikeManagedSymbol(String s) {
		int dot = s.indexOf('.');
		int colons = s.indexOf("::");
		if (dot <= 0 && colons <= 0) {
			return false;
		}
		if (s.startsWith(".") || s.endsWith(".") || s.contains("..")) {
			return false;
		}
		int alphaCount = 0;
		for (int i = 0; i < s.length(); i++) {
			char c = s.charAt(i);
			if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')) {
				alphaCount++;
			}
		}
		return alphaCount >= 4;
	}

	private static String[] splitNamespaceAndName(String full, String fallbackSection) {
		String ns = "NativeAOT/" + fallbackSection;
		String name = full;
		int dblColon = full.lastIndexOf("::");
		if (dblColon > 0 && dblColon + 2 < full.length()) {
			ns = "NativeAOT/" + full.substring(0, dblColon).replace('.', '/');
			name = full.substring(dblColon + 2);
		}
		else {
			int lastDot = full.lastIndexOf('.');
			if (lastDot > 0 && lastDot + 1 < full.length()) {
				ns = "NativeAOT/" + full.substring(0, lastDot).replace('.', '/');
				name = full.substring(lastDot + 1);
			}
		}
		return new String[] { sanitizeNamespace(ns), sanitizeSymbol(name) };
	}

	private static void addSeed(List<SeedEntry> seeds, Set<String> seenKeys,
			Address addr, String name, String namespace) {
		if (addr == null || name == null || name.isEmpty() || seeds.size() >= MAX_SEEDS) {
			return;
		}
		String key = addr.toString() + "\t" + name + "\t" + namespace;
		if (seenKeys.add(key)) {
			seeds.add(new SeedEntry(addr, name, namespace));
		}
	}

	private boolean applyNonDestructiveLabel(SymbolTable table, Address addr,
			String label, Namespace ns) {
		if (label == null || label.isEmpty()) {
			return false;
		}
		try {
			for (Symbol existing : table.getSymbols(addr)) {
				if (existing.getName().equals(label)) {
					return false;
				}
			}
			// SourceType.ANALYSIS preserves any existing USER_DEFINED/IMPORTED primary symbol.
			table.createLabel(addr, label, ns, SourceType.ANALYSIS);
			return true;
		}
		catch (Exception e) {
			return false;
		}
	}

	private Namespace ensureNamespace(SymbolTable table, String rawNs) throws Exception {
		Namespace current = currentProgram.getGlobalNamespace();
		if (rawNs == null || rawNs.isEmpty()) {
			return current;
		}
		String normalized = rawNs.replace("::", "/").replace('\\', '/');
		for (String part : normalized.split("/")) {
			String seg = sanitizeSymbol(part);
			if (seg.isEmpty()) {
				continue;
			}
			current = table.getOrCreateNameSpace(current, seg, SourceType.ANALYSIS);
		}
		return current;
	}

	private void writeSeedTsv(Path outPath, List<SeedEntry> seeds, List<HeaderInfo> headers) throws Exception {
		Path parent = outPath.toAbsolutePath().getParent();
		if (parent != null) {
			Files.createDirectories(parent);
		}
		try (BufferedWriter writer = Files.newBufferedWriter(outPath, StandardCharsets.UTF_8)) {
			writer.write("# Decompilator-RS NativeAOT / ReadyToRun recovered seeds");
			writer.newLine();
			if (headers.isEmpty()) {
				writer.write("# No ReadyToRun (RTR\\0) headers detected in this program.");
				writer.newLine();
			}
			writer.write("address\tname\tnamespace");
			writer.newLine();
			for (SeedEntry seed : seeds) {
				writer.write(formatHexAddress(seed.address));
				writer.write('\t');
				writer.write(seed.name);
				writer.write('\t');
				writer.write(seed.namespace);
				writer.newLine();
			}
		}
	}

	private void emitSummary(List<HeaderInfo> headers, int seedsRecovered, int labelsApplied,
			int bookmarksApplied, Path outSeedPath) {
		StringBuilder sb = new StringBuilder(512);
		sb.append("{\"found\":").append(!headers.isEmpty());
		sb.append(",\"headers_count\":").append(headers.size());
		sb.append(",\"sections_count\":").append(countSections(headers));
		sb.append(",\"seeds_recovered\":").append(seedsRecovered);
		sb.append(",\"labels_applied\":").append(labelsApplied);
		sb.append(",\"bookmarks_applied\":").append(bookmarksApplied);
		sb.append(",\"seed_file\":");
		if (outSeedPath != null) {
			sb.append('"').append(jsonEscape(outSeedPath.toString())).append('"');
		}
		else {
			sb.append("null");
		}
		sb.append(",\"headers\":[");
		for (int i = 0; i < headers.size(); i++) {
			if (i > 0) {
				sb.append(',');
			}
			HeaderInfo h = headers.get(i);
			sb.append("{\"address\":\"").append(formatHexAddress(h.address)).append('"');
			sb.append(",\"block\":\"").append(jsonEscape(h.blockName)).append('"');
			sb.append(",\"layout\":\"").append(jsonEscape(h.layout)).append('"');
			sb.append(",\"major\":").append(h.majorVersion);
			sb.append(",\"minor\":").append(h.minorVersion);
			sb.append(",\"flags\":\"").append(String.format(Locale.ROOT, "0x%08x", h.flags)).append('"');
			sb.append(",\"declared_sections\":").append(h.declaredSections);
			sb.append(",\"compiler\":");
			if (h.compilerId != null) {
				sb.append('"').append(jsonEscape(h.compilerId)).append('"');
			}
			else {
				sb.append("null");
			}
			sb.append(",\"sections\":[");
			for (int j = 0; j < h.sections.size(); j++) {
				if (j > 0) {
					sb.append(',');
				}
				SectionInfo s = h.sections.get(j);
				sb.append("{\"type\":").append(s.typeId);
				sb.append(",\"name\":\"").append(jsonEscape(s.typeName)).append('"');
				sb.append(",\"address\":");
				if (s.address != null) {
					sb.append('"').append(formatHexAddress(s.address)).append('"');
				}
				else {
					sb.append("null");
				}
				sb.append(",\"size\":").append(s.size).append('}');
			}
			sb.append("]}");
		}
		sb.append("]}");
		println("#DCB-NATIVEAOT\t" + sb);
	}

	private static int countSections(List<HeaderInfo> headers) {
		int total = 0;
		for (HeaderInfo h : headers) {
			total += h.sections.size();
		}
		return total;
	}

	private Address resolveRvaOrAddress(Memory memory, Address imageBase, long rva) {
		if (rva <= 0L) {
			return null;
		}
		try {
			Address rel = imageBase.add(rva);
			if (memory.contains(rel)) {
				return rel;
			}
		}
		catch (Exception ignored) {
			// Fall through to absolute address lookup.
		}
		AddressSpace space = currentProgram.getAddressFactory().getDefaultAddressSpace();
		return toMemoryAddress(memory, space, rva);
	}

	private static String formatHexAddress(Address addr) {
		return "0x" + Long.toHexString(addr.getOffset());
	}

	private static Address toMemoryAddress(Memory memory, AddressSpace space, long value) {
		try {
			Address addr = space.getAddress(value);
			return memory.contains(addr) ? addr : null;
		}
		catch (Exception e) {
			return null;
		}
	}

	private static boolean readExact(Memory memory, Address addr, byte[] dst) {
		try {
			int n = memory.getBytes(addr, dst);
			return n == dst.length;
		}
		catch (Exception e) {
			return false;
		}
	}

	private static String readAsciiString(Memory memory, Address addr, int maxLen) {
		if (maxLen <= 0) {
			return "";
		}
		byte[] buf = new byte[maxLen];
		if (!readExact(memory, addr, buf)) {
			return "";
		}
		int len = 0;
		while (len < buf.length) {
			int b = buf[len] & 0xFF;
			if (b == 0) {
				break;
			}
			if (b < 0x20 || b > 0x7E) {
				return "";
			}
			len++;
		}
		return new String(buf, 0, len, StandardCharsets.US_ASCII).trim();
	}

	private static int blockPriority(MemoryBlock block) {
		String lower = block.getName().toLowerCase(Locale.ROOT);
		if (PRIORITY_BLOCKS.contains(lower)) {
			return 0;
		}
		if (lower.startsWith("__text") || lower.startsWith("__data")) {
			return 1;
		}
		return 2;
	}

	private static boolean isDefaultFunctionName(String name) {
		return name == null
			|| name.isEmpty()
			|| name.startsWith("FUN_")
			|| name.startsWith("LAB_")
			|| name.startsWith("sub_");
	}

	private static boolean isIdentStart(byte b) {
		int c = b & 0xFF;
		return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_';
	}

	private static boolean isManagedIdentChar(byte b) {
		int c = b & 0xFF;
		return (c >= 'A' && c <= 'Z')
			|| (c >= 'a' && c <= 'z')
			|| (c >= '0' && c <= '9')
			|| c == '_'
			|| c == '.'
			|| c == ':'
			|| c == '`'
			|| c == '$';
	}

	private static String sanitizeSymbol(String raw) {
		if (raw == null) {
			return "";
		}
		String cleaned = raw.trim()
			.replaceAll("\\s+", "_")
			.replaceAll("[^A-Za-z0-9_.$`<>-]", "_");
		if (cleaned.length() > MAX_SEED_NAME_LEN) {
			cleaned = cleaned.substring(0, MAX_SEED_NAME_LEN);
		}
		return cleaned;
	}

	private static String sanitizeNamespace(String raw) {
		if (raw == null) {
			return "NativeAOT";
		}
		String[] parts = raw.replace('\\', '/').split("/");
		StringBuilder sb = new StringBuilder();
		for (String part : parts) {
			String seg = sanitizeSymbol(part);
			if (seg.isEmpty()) {
				continue;
			}
			if (sb.length() > 0) {
				sb.append('/');
			}
			sb.append(seg);
		}
		return sb.length() == 0 ? "NativeAOT" : sb.toString();
	}

	private static int readUShortLe(byte[] b, int off) {
		return (b[off] & 0xFF) | ((b[off + 1] & 0xFF) << 8);
	}

	private static int readIntLe(byte[] b, int off) {
		return (b[off] & 0xFF)
			| ((b[off + 1] & 0xFF) << 8)
			| ((b[off + 2] & 0xFF) << 16)
			| ((b[off + 3] & 0xFF) << 24);
	}

	private static long readUIntLe(byte[] b, int off) {
		return readIntLe(b, off) & 0xFFFF_FFFFL;
	}

	private static long readLongLe(byte[] b, int off) {
		long lo = readUIntLe(b, off);
		long hi = readUIntLe(b, off + 4);
		return lo | (hi << 32);
	}

	private static String sectionTypeName(int typeId) {
		String known = SECTION_NAMES.get(typeId);
		return known != null ? known : ("Section_" + typeId);
	}

	private static Map<Integer, String> buildSectionNames() {
		Map<Integer, String> m = new LinkedHashMap<>();
		// Standard ReadyToRun (CoreCLR / Crossgen2) 100-series sections
		m.put(100, "CompilerIdentifier");
		m.put(101, "ImportSections");
		m.put(102, "RuntimeFunctions");
		m.put(103, "MethodDefEntryPoints");
		m.put(104, "ExceptionInfo");
		m.put(105, "DebugInfo");
		m.put(106, "DelayLoadMethodCallThunks");
		m.put(107, "AvailableTypes");
		m.put(108, "AvailableTypes");
		m.put(109, "InstanceMethodEntryPoints");
		m.put(110, "InliningInfo");
		m.put(111, "ProfileDataInfo");
		m.put(112, "ManifestMetadata");
		m.put(113, "AttributePresence");
		m.put(114, "InliningInfo2");
		m.put(115, "ComponentAssemblies");
		m.put(116, "OwnerCompositeExecutable");
		m.put(117, "PgoInstrumentationData");
		m.put(118, "ManifestAssemblyMvids");
		m.put(119, "CrossModuleInlineInfo");
		m.put(120, "HotColdMap");
		m.put(121, "MethodIsGenericMap");
		m.put(122, "EnclosingTypeMap");
		m.put(123, "TypeGenericInfoMap");
		m.put(124, "ExternalTypeMaps");
		m.put(125, "ProxyTypeMap");
		// NativeAOT runtime 200-series sections
		m.put(200, "StringTable");
		m.put(201, "GCStaticRegion");
		m.put(202, "ThreadStaticRegion");
		m.put(203, "InterfaceDispatchTable");
		m.put(204, "TypeManagerIndirection");
		m.put(205, "EagerCctor");
		m.put(206, "FrozenObjectRegion");
		m.put(207, "DehydratedData");
		m.put(208, "ThreadStaticOffsetRegion");
		m.put(209, "ImportAddressTables");
		m.put(210, "ModuleInitializerList");
		m.put(211, "LoopHijackFlag");
		// NativeAOT reflection and native layout 300-series sections
		m.put(300, "ReadOnlyBlobRegion");
		m.put(301, "NativeLayoutInfo");
		m.put(302, "NativeReferences");
		m.put(303, "GenericsHashtable");
		m.put(304, "NativeStatics");
		m.put(305, "StaticsInfoHashtable");
		m.put(306, "GenericMethodsHashtable");
		m.put(307, "ExactMethodInstantiationsHashtable");
		m.put(308, "VirtualInvokeMap");
		m.put(309, "CommonFixupsTable");
		m.put(310, "FieldAccessMap");
		m.put(311, "CCtorContextMap");
		m.put(312, "InvokeMap");
		m.put(313, "ArrayMap");
		m.put(314, "TypeMap");
		m.put(315, "TypeMapAssemblyTargets");
		m.put(316, "ExternalTypeMaps");
		m.put(317, "ProxyTypeMap");
		m.put(318, "TypeMapGroupHashTable");
		m.put(319, "EmbeddedMetadata");
		m.put(320, "BlobIdResourceIndex");
		return m;
	}

	private static String jsonEscape(String s) {
		if (s == null) {
			return "";
		}
		StringBuilder sb = new StringBuilder(s.length() + 8);
		for (int i = 0; i < s.length(); i++) {
			char c = s.charAt(i);
			switch (c) {
				case '"':
					sb.append("\\\"");
					break;
				case '\\':
					sb.append("\\\\");
					break;
				case '\b':
					sb.append("\\b");
					break;
				case '\f':
					sb.append("\\f");
					break;
				case '\n':
					sb.append("\\n");
					break;
				case '\r':
					sb.append("\\r");
					break;
				case '\t':
					sb.append("\\t");
					break;
				default:
					if (c < 0x20 || c > 0x7E) {
						sb.append(String.format(Locale.ROOT, "\\u%04x", (int) c));
					}
					else {
						sb.append(c);
					}
					break;
			}
		}
		return sb.toString();
	}
}
