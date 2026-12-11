// Decompilator: name the functions of a Unity IL2CPP game's native code (libil2cpp.so,
// GameAssembly.dll, GameAssembly.dylib or UnityFramework) from the method-addresses.tsv
// Decompilator writes next to Cpp2IL's output.
//
// Run it after Ghidra has imported and analysed the binary:
//   - Script Manager: add the folder that holds this file, run ApplyIl2CppNames, pick
//     method-addresses.tsv;
//   - headless: analyzeHeadless <project> <name> -process <binary> -scriptPath <folder>
//       -postScript ApplyIl2CppNames.java <path to method-addresses.tsv>
//
// The file has a header line, then one method per line:
//   rva <tab> offset <tab> length <tab> assembly <tab> Namespace.Type$$Method
// The RVA is relative to the image base, which Ghidra applies here.
//
// @category Decompilator

import java.io.BufferedReader;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

import ghidra.app.cmd.disassemble.DisassembleCommand;
import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.listing.Function;
import ghidra.program.model.symbol.SourceType;

public class ApplyIl2CppNames extends GhidraScript {

	@Override
	protected void run() throws Exception {
		String[] args = getScriptArgs();
		File tsv = args.length > 0 ? new File(args[0]) : askFile("method-addresses.tsv written by Decompilator", "Name the functions");
		Address base = currentProgram.getImageBase();
		int renamed = 0;
		int created = 0;
		int failed = 0;
		try (BufferedReader r = Files.newBufferedReader(tsv.toPath(), StandardCharsets.UTF_8)) {
			String line = r.readLine(); // header
			while ((line = r.readLine()) != null) {
				if (monitor.isCancelled()) {
					break;
				}
				String[] f = line.split("\t");
				if (f.length < 5 || f[0].isEmpty()) {
					continue;
				}
				// Ghidra names may not contain white space.
				String name = f[4].replaceAll("\\s+", "_");
				try {
					Address at = base.add(Long.decode(f[0]));
					Function fn = getFunctionAt(at);
					if (fn == null) {
						if (getInstructionAt(at) == null) {
							new DisassembleCommand(at, null, true).applyTo(currentProgram, monitor);
						}
						fn = createFunction(at, name);
						if (fn == null) {
							failed++;
							continue;
						}
						created++;
					}
					else {
						fn.setName(name, SourceType.IMPORTED);
						renamed++;
					}
				}
				catch (Exception e) {
					failed++;
				}
			}
		}
		println(String.format("ApplyIl2CppNames: %d functions renamed, %d created, %d could not be named.", renamed, created, failed));
	}
}
