// Decompilator-RS: unified symbol and function address seeder for Ghidra 11.x & 12.x.
//
// Applies function names and optional namespaces from a tab-separated seed file produced
// by Go pclntab extraction, Unity IL2CPP metadata recovery, or unwind/PDB parsers.
//
// TSV schema (one entry per line; blank lines and '#' comments are ignored; optional header):
//   address <TAB> name [<TAB> namespace]
//
// Address forms accepted:
//   - Absolute hex address: "0x140001234" or "140001234"
//   - Image-base-relative RVA: "rva:0x1234" or "rva:1234"
//
// Usage (headless):
//   analyzeHeadless <projectDir> <projectName> -process <program> \
//     -scriptPath <ghidraDir> -postScript ApplySeeds.java <path/to/seeds.tsv>
//
// @category Decompilator

import java.io.BufferedReader;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.HashSet;
import java.util.Set;

import ghidra.app.cmd.disassemble.DisassembleCommand;
import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.listing.Function;
import ghidra.program.model.symbol.Namespace;
import ghidra.program.model.symbol.SourceType;
import ghidra.program.model.symbol.SymbolTable;

public class ApplySeeds extends GhidraScript {

	@Override
	protected void run() throws Exception {
		String[] args = getScriptArgs();
		File tsv = args.length > 0 ? new File(args[0]) : askFile("Select seeds TSV file", "Apply Seeds");
		if (!tsv.isFile()) {
			throw new IllegalArgumentException("seed file does not exist: " + tsv);
		}

		Address imageBase = currentProgram.getImageBase();
		SymbolTable symbolTable = currentProgram.getSymbolTable();
		Set<Address> primaryNamed = new HashSet<>();

		int renamed = 0;
		int created = 0;
		int aliased = 0;
		int skipped = 0;
		int failed = 0;

		int tx = currentProgram.startTransaction("Decompilator: ApplySeeds");
		boolean commit = false;
		try (BufferedReader reader = Files.newBufferedReader(tsv.toPath(), StandardCharsets.UTF_8)) {
			String line;
			boolean firstDataLine = true;
			while ((line = reader.readLine()) != null) {
				if (monitor.isCancelled()) {
					break;
				}
				String trimmed = line.trim();
				if (trimmed.isEmpty() || trimmed.startsWith("#")) {
					continue;
				}
				String[] cols = line.split("\t", -1);
				if (cols.length < 2) {
					skipped++;
					continue;
				}
				String rawAddr = cols[0].trim();
				String rawName = cols[1].trim();
				String rawNs = cols.length >= 3 ? cols[2].trim() : "";

				if (firstDataLine && (rawAddr.equalsIgnoreCase("address") || rawAddr.equalsIgnoreCase("rva"))) {
					firstDataLine = false;
					continue;
				}
				firstDataLine = false;

				if (rawAddr.isEmpty() || rawName.isEmpty()) {
					skipped++;
					continue;
				}

				String cleanName = sanitizeSymbol(rawName);
				if (cleanName.isEmpty()) {
					skipped++;
					continue;
				}

				try {
					Address at = parseSeedAddress(rawAddr, imageBase);
					if (at == null || !currentProgram.getMemory().contains(at)) {
						skipped++;
						continue;
					}
					Namespace targetNs = ensureNamespace(symbolTable, rawNs);

					Function fn = getFunctionAt(at);
					if (fn != null && primaryNamed.contains(at)) {
						symbolTable.createLabel(at, cleanName, targetNs, SourceType.IMPORTED);
						aliased++;
						continue;
					}

					if (fn == null) {
						if (getInstructionAt(at) == null) {
							new DisassembleCommand(at, null, true).applyTo(currentProgram, monitor);
						}
						fn = createFunction(at, cleanName);
						if (fn == null) {
							failed++;
							continue;
						}
						if (targetNs != null && !targetNs.isGlobal()) {
							fn.setParentNamespace(targetNs);
						}
						created++;
					}
					else {
						fn.setName(cleanName, SourceType.IMPORTED);
						if (targetNs != null && !targetNs.isGlobal()) {
							fn.setParentNamespace(targetNs);
						}
						renamed++;
					}
					primaryNamed.add(at);
				}
				catch (Exception e) {
					failed++;
				}
			}
			commit = true;
		}
		finally {
			currentProgram.endTransaction(tx, commit);
		}

		String summary = String.format(
			"{\"renamed\":%d,\"created\":%d,\"aliased\":%d,\"skipped\":%d,\"failed\":%d}",
			renamed, created, aliased, skipped, failed);
		println("#DCB-SEEDS\t" + summary);
		println(String.format(
			"ApplySeeds: %d renamed, %d created, %d aliased, %d skipped, %d failed.",
			renamed, created, aliased, skipped, failed));
	}

	private Address parseSeedAddress(String raw, Address imageBase) {
		String s = raw.trim();
		if (s.regionMatches(true, 0, "rva:", 0, 4)) {
			String offsetStr = s.substring(4).trim();
			long rva = Long.decode(offsetStr);
			if (rva == 0L) {
				return null;
			}
			return imageBase.add(rva);
		}
		if (s.startsWith("0x") || s.startsWith("0X")) {
			s = s.substring(2);
		}
		if (s.equals("0")) {
			return null;
		}
		return currentProgram.getAddressFactory().getAddress(s);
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
			current = table.getOrCreateNameSpace(current, seg, SourceType.IMPORTED);
		}
		return current;
	}

	private static String sanitizeSymbol(String raw) {
		String cleaned = raw.trim().replaceAll("\\s+", "_");
		if (cleaned.length() > 200) {
			cleaned = cleaned.substring(0, 200);
		}
		return cleaned;
	}
}
