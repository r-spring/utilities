//! Static metadata and hardening inspection for native executables.
//!
//! Safely parses PE32/PE32+, ELF32/ELF64, and Mach-O 32/64/Universal headers
//! strictly via `.get(..)` bounds-checked slice reads (zero unchecked indexing,
//! zero `unsafe`). Extracts architecture, pointer width, hardening flags
//! (ASLR/PIE, NX/DEP, CFG, RELRO, code signatures, FairPlay encryption),
//! .NET CLR presence, debug indicators, Go build info, and compiler/packer hints.

use serde::{Deserialize, Serialize};

use crate::coverage::{Coverage, Finding, FindingSeverity, Limitation};
use crate::formats::find_subslice;

/// Maximum number of sections or segments collected per binary header.
const MAX_SECTIONS: usize = 128;
/// Maximum number of ELF program headers walked.
const MAX_ELF_PHDRS: usize = 128;
/// Maximum number of Mach-O load commands walked.
const MAX_MACHO_CMDS: usize = 256;
/// Maximum number of slices walked in a Mach-O Universal binary.
const MAX_FAT_ARCHES: usize = 39;

/// Native executable container family.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeKind {
    /// Windows Portable Executable (PE32 or PE32+).
    Pe,
    /// Executable and Linkable Format (ELF32 or ELF64).
    Elf,
    /// Single-architecture Mach-O executable, library, or bundle.
    MachO,
    /// Universal ("fat") Mach-O container holding multiple architectures.
    MachOUniversal,
}

/// Binary exploit-mitigation, signature, and encryption metadata.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HardeningInfo {
    /// Whether ASLR (`DYNAMIC_BASE`) or PIE (`ET_DYN` / `MH_PIE`) is enabled.
    pub aslr_or_pie: Option<bool>,
    /// Whether NX/DEP (`NX_COMPAT`, non-exec `PT_GNU_STACK`, or Mach-O non-exec stack) is enabled.
    pub nx_or_dep: Option<bool>,
    /// Whether Windows Control Flow Guard (`GUARD_CF`) is enabled.
    pub cfg: Option<bool>,
    /// ELF RELRO posture (`"full"`, `"partial"`, or `"none"`), when applicable.
    pub relro: Option<String>,
    /// Whether a code-signature table or Mach-O `LC_CODE_SIGNATURE` is present.
    pub signed_or_certs: Option<bool>,
    /// Whether Mach-O FairPlay encryption (`LC_ENCRYPTION_INFO*` with `cryptid != 0`) is active.
    pub fairplay_encrypted: Option<bool>,
}

/// Static header inspection report for a native binary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeMetadata {
    /// Detected native binary format family.
    pub kind: NativeKind,
    /// Normalized CPU architecture string (e.g. `"x86_64"`, `"aarch64"`, `"x86"`).
    pub arch: String,
    /// Pointer width in bits (`32`, `64`, or `0` if heterogeneous/unknown).
    pub bits: u8,
    /// True if a PE binary carries a non-empty .NET CLR runtime header (data directory 14).
    pub is_dotnet: bool,
    /// True if debug directory, `.debug_*` sections, CodeView PDB, or `__DWARF` was observed.
    pub has_debug_info: bool,
    /// Extracted Go toolchain version if `\xff Go buildinf:` was detected.
    pub go_build_info: Option<String>,
    /// Compiler, runtime, or packer hints observed in headers/strings.
    pub compiler_hints: Vec<String>,
    /// Exploit-mitigation and signature flags.
    pub hardening: HardeningInfo,
    /// Section or segment names observed in the binary header (bounded).
    pub sections: Vec<String>,
    /// Honest coverage status for this header inspection.
    pub coverage: Coverage,
    /// Security and structural findings produced while inspecting the binary.
    pub findings: Vec<Finding>,
    /// Explicit limitations encountered while parsing the provided bytes.
    pub limitations: Vec<Limitation>,
}

/// Inspects raw bytes for PE, ELF, or Mach-O (32/64/Universal) binary metadata.
#[must_use]
pub fn inspect_native_bytes(bytes: &[u8]) -> Option<NativeMetadata> {
    if bytes.get(0..2) == Some(b"MZ") {
        return inspect_pe(bytes);
    }
    if bytes.get(0..4) == Some(b"\x7fELF") {
        return inspect_elf(bytes);
    }
    if let Some(magic_be) = read_u32_be(bytes, 0) {
        match magic_be {
            0xFEED_FACE | 0xCEFA_EDFE | 0xFEED_FACF | 0xCFFA_EDFE => {
                return inspect_macho_single(bytes, magic_be);
            }
            0xCAFE_BABE | 0xCAFE_BABF => {
                // Disambiguate Mach-O Universal vs Java .class:
                // Mach-O fat_header stores nfat_arch at bytes 4..8 (1..40).
                // Java .class stores minor(u16) + major(u16 >= 45) => u32 >= 45.
                let nfat_arch = read_u32_be(bytes, 4)?;
                if (1..40).contains(&nfat_arch) {
                    return inspect_macho_universal(bytes, magic_be == 0xCAFE_BABF, nfat_arch);
                }
            }
            _ => {}
        }
    }
    None
}

fn read_u16_le(bytes: &[u8], offset: usize) -> Option<u16> {
    let end = offset.checked_add(2)?;
    let arr: [u8; 2] = bytes.get(offset..end)?.try_into().ok()?;
    Some(u16::from_le_bytes(arr))
}

fn read_u16_be(bytes: &[u8], offset: usize) -> Option<u16> {
    let end = offset.checked_add(2)?;
    let arr: [u8; 2] = bytes.get(offset..end)?.try_into().ok()?;
    Some(u16::from_be_bytes(arr))
}

fn read_u32_le(bytes: &[u8], offset: usize) -> Option<u32> {
    let end = offset.checked_add(4)?;
    let arr: [u8; 4] = bytes.get(offset..end)?.try_into().ok()?;
    Some(u32::from_le_bytes(arr))
}

fn read_u32_be(bytes: &[u8], offset: usize) -> Option<u32> {
    let end = offset.checked_add(4)?;
    let arr: [u8; 4] = bytes.get(offset..end)?.try_into().ok()?;
    Some(u32::from_be_bytes(arr))
}

fn read_u64_le(bytes: &[u8], offset: usize) -> Option<u64> {
    let end = offset.checked_add(8)?;
    let arr: [u8; 8] = bytes.get(offset..end)?.try_into().ok()?;
    Some(u64::from_le_bytes(arr))
}

fn read_u64_be(bytes: &[u8], offset: usize) -> Option<u64> {
    let end = offset.checked_add(8)?;
    let arr: [u8; 8] = bytes.get(offset..end)?.try_into().ok()?;
    Some(u64::from_be_bytes(arr))
}

fn read_u16_endian(bytes: &[u8], offset: usize, little: bool) -> Option<u16> {
    if little {
        read_u16_le(bytes, offset)
    } else {
        read_u16_be(bytes, offset)
    }
}

fn read_u32_endian(bytes: &[u8], offset: usize, little: bool) -> Option<u32> {
    if little {
        read_u32_le(bytes, offset)
    } else {
        read_u32_be(bytes, offset)
    }
}

fn read_u64_endian(bytes: &[u8], offset: usize, little: bool) -> Option<u64> {
    if little {
        read_u64_le(bytes, offset)
    } else {
        read_u64_be(bytes, offset)
    }
}

fn decode_cstr_bounded(slice: &[u8]) -> String {
    let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
    let valid = slice.get(..end).unwrap_or(slice);
    String::from_utf8_lossy(valid).into_owned()
}

fn push_unique(list: &mut Vec<String>, item: &str) {
    if !list.iter().any(|existing| existing == item) {
        list.push(item.to_string());
    }
}

/// Scans `bytes` for Go's `\xff Go buildinf:` header and extracts the Go version when inline.
fn extract_go_build_info(bytes: &[u8]) -> Option<String> {
    let magic = b"\xff Go buildinf:";
    let pos = find_subslice(bytes, magic)?;
    let flags = bytes.get(pos.checked_add(15)?).copied()?;
    // Go 1.18+ sets flag bit 0x02 when version + modinfo strings are stored inline at +32.
    if (flags & 0x02) != 0
        && let Some(inline_start) = pos.checked_add(32)
        && let Some((str_len, varint_len)) = read_uleb128(bytes, inline_start)
        && let Some(str_start) = inline_start.checked_add(varint_len)
        && let Ok(len_usize) = usize::try_from(str_len)
        && (1..=128).contains(&len_usize)
        && let Some(str_end) = str_start.checked_add(len_usize)
        && let Some(raw) = bytes.get(str_start..str_end)
        && let Ok(version) = std::str::from_utf8(raw)
    {
        return Some(version.to_string());
    }
    Some("present".to_string())
}

fn read_uleb128(bytes: &[u8], offset: usize) -> Option<(u64, usize)> {
    let mut result: u64 = 0;
    let mut shift: u32 = 0;
    for idx in 0..10usize {
        let byte = bytes.get(offset.checked_add(idx)?).copied()?;
        let low = u64::from(byte & 0x7F);
        let shifted = low.checked_shl(shift)?;
        result |= shifted;
        if (byte & 0x80) == 0 {
            return Some((result, idx + 1));
        }
        shift = shift.checked_add(7)?;
    }
    None
}

fn scan_common_hints(
    bytes: &[u8],
    sections: &[String],
    compiler_hints: &mut Vec<String>,
    findings: &mut Vec<Finding>,
    go_build_info: &mut Option<String>,
) {
    if go_build_info.is_none() {
        *go_build_info = extract_go_build_info(bytes);
    }
    let has_go_section = sections
        .iter()
        .any(|s| s == ".gopclntab" || s == ".go.buildinfo" || s == "__gopclntab");
    if go_build_info.is_some() || has_go_section {
        push_unique(compiler_hints, "go");
    }

    let has_upx_section = sections
        .iter()
        .any(|s| s.starts_with("UPX") || s.starts_with(".UPX"));
    if has_upx_section || find_subslice(bytes, b"UPX!").is_some() {
        push_unique(compiler_hints, "upx");
        findings.push(Finding::new(
            FindingSeverity::Warning,
            "packed_upx",
            "Binary contains UPX packer markers or section names.",
            None,
        ));
    }

    if find_subslice(bytes, b"rustc/").is_some()
        || find_subslice(bytes, b"rust_begin_unwind").is_some()
        || sections.iter().any(|s| s == ".rustc")
    {
        push_unique(compiler_hints, "rust");
    }
}

fn inspect_pe(bytes: &[u8]) -> Option<NativeMetadata> {
    let pe_off_u32 = read_u32_le(bytes, 0x3C)?;
    let pe_off = usize::try_from(pe_off_u32).ok()?;
    let pe_sig_end = pe_off.checked_add(4)?;
    if bytes.get(pe_off..pe_sig_end) != Some(b"PE\0\0") {
        return None;
    }

    let coff = pe_sig_end;
    let machine = read_u16_le(bytes, coff)?;
    let num_sections = read_u16_le(bytes, coff.checked_add(2)?)?;
    let opt_size = read_u16_le(bytes, coff.checked_add(16)?)?;

    let arch = match machine {
        0x014c => "x86".to_string(),
        0x8664 => "x86_64".to_string(),
        0x01c0 | 0x01c4 => "arm".to_string(),
        0xaa64 => "aarch64".to_string(),
        0x5032 => "riscv32".to_string(),
        0x5064 => "riscv64".to_string(),
        0x0200 => "ia64".to_string(),
        other => format!("unknown(0x{other:04x})"),
    };

    let opt = coff.checked_add(20)?;
    let opt_size_usize = usize::from(opt_size);
    let mut coverage = Coverage::Complete;
    let mut findings = Vec::new();
    let mut limitations = Vec::new();
    let mut compiler_hints = Vec::new();
    let mut hardening = HardeningInfo::default();
    let mut bits: u8 = 0;
    let mut is_dotnet = false;
    let mut has_debug_info = false;

    if opt_size_usize >= 2
        && let Some(magic) = read_u16_le(bytes, opt)
    {
        let (detected_bits, num_rva_rel, data_dir_rel) = match magic {
            0x010b => (32u8, 92usize, 96usize),
            0x020b => (64u8, 108usize, 112usize),
            _ => (0u8, 0usize, 0usize),
        };
        bits = detected_bits;

        if bits != 0 {
            if opt_size_usize >= 72
                && let Some(dll_chars) = read_u16_le(bytes, opt.checked_add(70)?)
            {
                let aslr = (dll_chars & 0x0040) != 0;
                let nx = (dll_chars & 0x0100) != 0;
                let cfg = (dll_chars & 0x4000) != 0;
                hardening.aslr_or_pie = Some(aslr);
                hardening.nx_or_dep = Some(nx);
                hardening.cfg = Some(cfg);
                if !aslr {
                    findings.push(Finding::new(
                        FindingSeverity::Warning,
                        "pe_no_aslr",
                        "PE DllCharacteristics does not set DYNAMIC_BASE (ASLR).",
                        Some(format!("offset:0x{:x}", opt + 70)),
                    ));
                }
                if !nx {
                    findings.push(Finding::new(
                        FindingSeverity::Warning,
                        "pe_no_nx",
                        "PE DllCharacteristics does not set NX_COMPAT (DEP).",
                        Some(format!("offset:0x{:x}", opt + 70)),
                    ));
                }
            } else {
                coverage = Coverage::Partial;
                limitations.push(Limitation::new(
                    "truncated_pe_optional_header",
                    "PE optional header truncated before DllCharacteristics.",
                ));
            }

            if opt_size_usize >= num_rva_rel + 4
                && let Some(num_rva_raw) = read_u32_le(bytes, opt.checked_add(num_rva_rel)?)
            {
                let num_rva = usize::try_from(num_rva_raw).unwrap_or(16).min(16);
                let data_dir_base = opt.checked_add(data_dir_rel)?;

                let read_dir_present = |dir_idx: usize| -> Option<bool> {
                    if dir_idx >= num_rva {
                        return Some(false);
                    }
                    let rel_end =
                        data_dir_rel.checked_add(dir_idx.checked_add(1)?.checked_mul(8)?)?;
                    if rel_end > opt_size_usize {
                        return None;
                    }
                    let entry_off = data_dir_base.checked_add(dir_idx.checked_mul(8)?)?;
                    let va = read_u32_le(bytes, entry_off)?;
                    let size = read_u32_le(bytes, entry_off.checked_add(4)?)?;
                    Some(va != 0 && size != 0)
                };

                if let Some(has_cert) = read_dir_present(4) {
                    hardening.signed_or_certs = Some(has_cert);
                }
                if let Some(has_dbg) = read_dir_present(6)
                    && has_dbg
                {
                    has_debug_info = true;
                }
                if let Some(has_clr) = read_dir_present(14)
                    && has_clr
                {
                    is_dotnet = true;
                    push_unique(&mut compiler_hints, "dotnet");
                }
            }
        }
    }

    // Parse section table.
    let mut sections = Vec::new();
    let sec_base = opt.checked_add(opt_size_usize)?;
    let total_sections = usize::from(num_sections);
    let capped_sections = total_sections.min(MAX_SECTIONS);
    if total_sections > MAX_SECTIONS {
        coverage = Coverage::Partial;
        limitations.push(Limitation::new(
            "pe_section_cap",
            format!("PE declares {total_sections} sections; capped inspection at {MAX_SECTIONS}."),
        ));
    }

    for idx in 0..capped_sections {
        let Some(entry_off) = idx.checked_mul(40).and_then(|d| sec_base.checked_add(d)) else {
            coverage = Coverage::Partial;
            break;
        };
        let Some(name_bytes) = bytes.get(entry_off..entry_off.saturating_add(8)) else {
            coverage = Coverage::Partial;
            limitations.push(Limitation::new(
                "truncated_pe_sections",
                format!("PE section table truncated at section {idx} of {total_sections}."),
            ));
            break;
        };
        let name = decode_cstr_bounded(name_bytes);
        if name.starts_with(".debug") {
            has_debug_info = true;
        }
        sections.push(name);
    }

    // Check MSVC Rich header inside DOS stub or CRT hints.
    if let Some(dos_stub) = bytes.get(0x40..pe_off)
        && find_subslice(dos_stub, b"Rich").is_some()
    {
        push_unique(&mut compiler_hints, "msvc");
    }
    if find_subslice(bytes, b"VCRUNTIME140").is_some()
        || find_subslice(bytes, b"MSVCP140").is_some()
    {
        push_unique(&mut compiler_hints, "msvc");
    }
    if find_subslice(bytes, b"RSDS").is_some() {
        has_debug_info = true;
    }

    let mut go_build_info = None;
    scan_common_hints(
        bytes,
        &sections,
        &mut compiler_hints,
        &mut findings,
        &mut go_build_info,
    );

    Some(NativeMetadata {
        kind: NativeKind::Pe,
        arch,
        bits,
        is_dotnet,
        has_debug_info,
        go_build_info,
        compiler_hints,
        hardening,
        sections,
        coverage,
        findings,
        limitations,
    })
}

fn inspect_elf(bytes: &[u8]) -> Option<NativeMetadata> {
    let ei_class = bytes.get(4).copied()?;
    let ei_data = bytes.get(5).copied()?;
    let bits: u8 = match ei_class {
        1 => 32,
        2 => 64,
        _ => return None,
    };
    let little = match ei_data {
        1 => true,
        2 => false,
        _ => return None,
    };

    let e_type = read_u16_endian(bytes, 16, little)?;
    let e_machine = read_u16_endian(bytes, 18, little)?;

    let arch = match e_machine {
        3 => "x86".to_string(),
        8 => "mips".to_string(),
        20 => "ppc".to_string(),
        21 => "ppc64".to_string(),
        22 => "s390x".to_string(),
        40 => "arm".to_string(),
        62 => "x86_64".to_string(),
        183 => "aarch64".to_string(),
        243 => {
            if bits == 64 {
                "riscv64".to_string()
            } else {
                "riscv32".to_string()
            }
        }
        258 => "loongarch".to_string(),
        other => format!("unknown(0x{other:04x})"),
    };

    let mut coverage = Coverage::Complete;
    let mut findings = Vec::new();
    let mut limitations = Vec::new();
    let mut compiler_hints = Vec::new();
    let mut sections = Vec::new();
    let mut has_debug_info = false;
    let mut hardening = HardeningInfo {
        aslr_or_pie: match e_type {
            2 => Some(false),
            3 => Some(true),
            _ => None,
        },
        ..HardeningInfo::default()
    };

    if hardening.aslr_or_pie == Some(false) {
        findings.push(Finding::new(
            FindingSeverity::Warning,
            "elf_no_pie",
            "ELF executable is non-PIE (ET_EXEC).",
            Some("offset:0x10".to_string()),
        ));
    }

    let (e_phoff, e_shoff, e_phentsize, e_phnum, e_shentsize, e_shnum, e_shstrndx) = if bits == 32 {
        (
            u64::from(read_u32_endian(bytes, 28, little)?),
            u64::from(read_u32_endian(bytes, 32, little)?),
            usize::from(read_u16_endian(bytes, 42, little)?),
            usize::from(read_u16_endian(bytes, 44, little)?),
            usize::from(read_u16_endian(bytes, 46, little)?),
            usize::from(read_u16_endian(bytes, 48, little)?),
            usize::from(read_u16_endian(bytes, 50, little)?),
        )
    } else {
        (
            read_u64_endian(bytes, 32, little)?,
            read_u64_endian(bytes, 40, little)?,
            usize::from(read_u16_endian(bytes, 54, little)?),
            usize::from(read_u16_endian(bytes, 56, little)?),
            usize::from(read_u16_endian(bytes, 58, little)?),
            usize::from(read_u16_endian(bytes, 60, little)?),
            usize::from(read_u16_endian(bytes, 62, little)?),
        )
    };

    // Inspect program headers for PT_GNU_STACK, PT_GNU_RELRO, and PT_DYNAMIC.
    let mut has_relro = false;
    let mut has_bind_now = false;
    let mut phdrs_inspected = false;

    if e_phoff > 0 && e_phnum > 0 && e_phentsize >= 32 {
        if let Ok(phoff) = usize::try_from(e_phoff) {
            let capped_ph = e_phnum.min(MAX_ELF_PHDRS);
            if e_phnum > MAX_ELF_PHDRS {
                coverage = Coverage::Partial;
                limitations.push(Limitation::new(
                    "elf_phdr_cap",
                    format!("ELF declares {e_phnum} program headers; capped at {MAX_ELF_PHDRS}."),
                ));
            }
            for idx in 0..capped_ph {
                let Some(entry_off) = idx
                    .checked_mul(e_phentsize)
                    .and_then(|d| phoff.checked_add(d))
                else {
                    coverage = Coverage::Partial;
                    break;
                };
                let Some(entry_end) = entry_off.checked_add(e_phentsize) else {
                    coverage = Coverage::Partial;
                    break;
                };
                if bytes.get(entry_off..entry_end).is_none() {
                    coverage = Coverage::Partial;
                    limitations.push(Limitation::new(
                        "truncated_elf_phdrs",
                        format!("ELF program header table truncated at entry {idx}."),
                    ));
                    break;
                }
                phdrs_inspected = true;
                let Some(p_type) = read_u32_endian(bytes, entry_off, little) else {
                    break;
                };
                let flags_off = if bits == 32 {
                    entry_off.checked_add(24)
                } else {
                    entry_off.checked_add(4)
                };
                match p_type {
                    0x6474_E551 => {
                        // PT_GNU_STACK
                        if let Some(off) = flags_off
                            && let Some(p_flags) = read_u32_endian(bytes, off, little)
                        {
                            let nx = (p_flags & 0x1) == 0;
                            hardening.nx_or_dep = Some(nx);
                            if !nx {
                                findings.push(Finding::new(
                                    FindingSeverity::Warning,
                                    "elf_executable_stack",
                                    "ELF PT_GNU_STACK requests an executable stack (PF_X set).",
                                    Some(format!("phdr:{idx}")),
                                ));
                            }
                        }
                    }
                    0x6474_E552 => {
                        // PT_GNU_RELRO
                        has_relro = true;
                    }
                    2 => {
                        // PT_DYNAMIC: check for BIND_NOW when within provided buffer.
                        if check_elf_dynamic_bind_now(bytes, entry_off, bits, little) {
                            has_bind_now = true;
                        }
                    }
                    _ => {}
                }
            }
        } else {
            coverage = Coverage::Partial;
            limitations.push(Limitation::new(
                "elf_phoff_overflow",
                "ELF program header offset exceeds addressable buffer size.",
            ));
        }
    }

    if phdrs_inspected {
        hardening.relro = Some(if has_relro && has_bind_now {
            "full".to_string()
        } else if has_relro {
            "partial".to_string()
        } else {
            "none".to_string()
        });
    }

    // Inspect section headers when present inside the provided buffer.
    if e_shoff > 0 && e_shnum > 0 && e_shentsize >= 40 {
        let sh_table_ok = parse_elf_sections(
            bytes,
            e_shoff,
            e_shentsize,
            e_shnum,
            e_shstrndx,
            bits,
            little,
            &mut sections,
            &mut has_debug_info,
            &mut limitations,
        );
        if !sh_table_ok {
            coverage = Coverage::Partial;
        }
    }

    let mut go_build_info = None;
    scan_common_hints(
        bytes,
        &sections,
        &mut compiler_hints,
        &mut findings,
        &mut go_build_info,
    );

    Some(NativeMetadata {
        kind: NativeKind::Elf,
        arch,
        bits,
        is_dotnet: false,
        has_debug_info,
        go_build_info,
        compiler_hints,
        hardening,
        sections,
        coverage,
        findings,
        limitations,
    })
}

fn check_elf_dynamic_bind_now(bytes: &[u8], phdr_off: usize, bits: u8, little: bool) -> bool {
    let (dyn_off, dyn_size, entry_size) = if bits == 32 {
        let Some(off) = read_u32_endian(bytes, phdr_off.saturating_add(4), little) else {
            return false;
        };
        let Some(sz) = read_u32_endian(bytes, phdr_off.saturating_add(16), little) else {
            return false;
        };
        (u64::from(off), u64::from(sz), 8usize)
    } else {
        let Some(off) = read_u64_endian(bytes, phdr_off.saturating_add(8), little) else {
            return false;
        };
        let Some(sz) = read_u64_endian(bytes, phdr_off.saturating_add(32), little) else {
            return false;
        };
        (off, sz, 16usize)
    };

    let Ok(start) = usize::try_from(dyn_off) else {
        return false;
    };
    let Ok(size) = usize::try_from(dyn_size) else {
        return false;
    };
    let Some(end) = start.checked_add(size) else {
        return false;
    };
    if bytes.get(start..end).is_none() {
        return false;
    }

    let max_entries = (size / entry_size).min(512);
    for idx in 0..max_entries {
        let Some(pos) = idx
            .checked_mul(entry_size)
            .and_then(|d| start.checked_add(d))
        else {
            break;
        };
        let (tag, val) = if bits == 32 {
            let Some(t) = read_u32_endian(bytes, pos, little) else {
                break;
            };
            let Some(v) = read_u32_endian(bytes, pos.saturating_add(4), little) else {
                break;
            };
            (u64::from(t), u64::from(v))
        } else {
            let Some(t) = read_u64_endian(bytes, pos, little) else {
                break;
            };
            let Some(v) = read_u64_endian(bytes, pos.saturating_add(8), little) else {
                break;
            };
            (t, v)
        };
        match tag {
            0 => break,                                      // DT_NULL
            24 => return true,                               // DT_BIND_NOW
            30 if (val & 0x08) != 0 => return true,          // DT_FLAGS: DF_BIND_NOW
            0x6FFF_FFFB if (val & 0x01) != 0 => return true, // DT_FLAGS_1: DF_1_NOW
            _ => {}
        }
    }
    false
}

#[allow(clippy::too_many_arguments)]
fn parse_elf_sections(
    bytes: &[u8],
    e_shoff: u64,
    e_shentsize: usize,
    e_shnum: usize,
    e_shstrndx: usize,
    bits: u8,
    little: bool,
    sections: &mut Vec<String>,
    has_debug_info: &mut bool,
    limitations: &mut Vec<Limitation>,
) -> bool {
    let Ok(shoff) = usize::try_from(e_shoff) else {
        limitations.push(Limitation::new(
            "truncated_elf_sections",
            "ELF section header table lies outside the inspected buffer.",
        ));
        return false;
    };
    let Some(table_bytes) = e_shnum.checked_mul(e_shentsize) else {
        limitations.push(Limitation::new(
            "truncated_elf_sections",
            "ELF section header table size overflow.",
        ));
        return false;
    };
    let Some(table_end) = shoff.checked_add(table_bytes) else {
        limitations.push(Limitation::new(
            "truncated_elf_sections",
            "ELF section header table end overflow.",
        ));
        return false;
    };
    if bytes.get(shoff..table_end).is_none() {
        limitations.push(Limitation::new(
            "truncated_elf_sections",
            "ELF section header table lies beyond the inspected byte slice.",
        ));
        return false;
    }

    if e_shstrndx >= e_shnum {
        return true;
    }
    let Some(str_shdr_off) = e_shstrndx
        .checked_mul(e_shentsize)
        .and_then(|d| shoff.checked_add(d))
    else {
        return false;
    };

    let (strtab_off_u64, strtab_size_u64) = if bits == 32 {
        let Some(o) = read_u32_endian(bytes, str_shdr_off.saturating_add(16), little) else {
            return false;
        };
        let Some(s) = read_u32_endian(bytes, str_shdr_off.saturating_add(20), little) else {
            return false;
        };
        (u64::from(o), u64::from(s))
    } else {
        let Some(o) = read_u64_endian(bytes, str_shdr_off.saturating_add(24), little) else {
            return false;
        };
        let Some(s) = read_u64_endian(bytes, str_shdr_off.saturating_add(32), little) else {
            return false;
        };
        (o, s)
    };

    let (Ok(strtab_off), Ok(strtab_size)) = (
        usize::try_from(strtab_off_u64),
        usize::try_from(strtab_size_u64),
    ) else {
        return false;
    };
    let Some(strtab_end) = strtab_off.checked_add(strtab_size) else {
        return false;
    };
    let Some(strtab) = bytes.get(strtab_off..strtab_end) else {
        limitations.push(Limitation::new(
            "truncated_elf_shstrtab",
            "ELF section string table lies beyond the inspected byte slice.",
        ));
        return false;
    };

    let mut complete = true;
    let capped = e_shnum.min(MAX_SECTIONS);
    if e_shnum > MAX_SECTIONS {
        complete = false;
        limitations.push(Limitation::new(
            "elf_section_cap",
            format!("ELF declares {e_shnum} sections; capped inspection at {MAX_SECTIONS}."),
        ));
    }

    for idx in 0..capped {
        let Some(entry_off) = idx
            .checked_mul(e_shentsize)
            .and_then(|d| shoff.checked_add(d))
        else {
            break;
        };
        let Some(sh_name_u32) = read_u32_endian(bytes, entry_off, little) else {
            break;
        };
        let Ok(sh_name) = usize::try_from(sh_name_u32) else {
            continue;
        };
        if let Some(tail) = strtab.get(sh_name..) {
            let name = decode_cstr_bounded(tail);
            if !name.is_empty() {
                if name.starts_with(".debug_") || name.starts_with(".zdebug_") {
                    *has_debug_info = true;
                }
                sections.push(name);
            }
        }
    }

    complete
}

fn macho_arch_name(cputype: u32) -> String {
    match cputype {
        0x0100_0007 => "x86_64".to_string(),
        0x0100_000C => "aarch64".to_string(),
        0x0200_000C => "arm64_32".to_string(),
        0x0000_0007 => "x86".to_string(),
        0x0000_000C => "arm".to_string(),
        0x0000_0012 => "ppc".to_string(),
        0x0100_0012 => "ppc64".to_string(),
        other => format!("unknown(0x{other:08x})"),
    }
}

fn inspect_macho_single(bytes: &[u8], magic_be: u32) -> Option<NativeMetadata> {
    let (bits, little, header_len) = match magic_be {
        0xFEED_FACE => (32u8, false, 28usize),
        0xCEFA_EDFE => (32u8, true, 28usize),
        0xFEED_FACF => (64u8, false, 32usize),
        0xCFFA_EDFE => (64u8, true, 32usize),
        _ => return None,
    };

    let cputype = read_u32_endian(bytes, 4, little)?;
    let ncmds = read_u32_endian(bytes, 16, little)?;
    let flags = read_u32_endian(bytes, 24, little)?;

    let arch = macho_arch_name(cputype);
    let pie = (flags & 0x0020_0000) != 0;
    let allow_stack_exec = (flags & 0x0002_0000) != 0;

    let mut hardening = HardeningInfo {
        aslr_or_pie: Some(pie),
        nx_or_dep: Some(!allow_stack_exec),
        ..HardeningInfo::default()
    };
    let mut coverage = Coverage::Complete;
    let mut findings = Vec::new();
    let mut limitations = Vec::new();
    let mut compiler_hints = Vec::new();
    let mut sections = Vec::new();
    let mut has_debug_info = false;

    if !pie {
        findings.push(Finding::new(
            FindingSeverity::Warning,
            "macho_no_pie",
            "Mach-O header does not set MH_PIE.",
            Some("offset:0x18".to_string()),
        ));
    }

    let ncmds_usize = usize::try_from(ncmds).unwrap_or(MAX_MACHO_CMDS);
    let capped_cmds = ncmds_usize.min(MAX_MACHO_CMDS);
    if ncmds_usize > MAX_MACHO_CMDS {
        coverage = Coverage::Partial;
        limitations.push(Limitation::new(
            "macho_cmd_cap",
            format!(
                "Mach-O declares {ncmds} load commands; capped inspection at {MAX_MACHO_CMDS}."
            ),
        ));
    }

    let mut cursor = header_len;
    for idx in 0..capped_cmds {
        let Some(cmd) = read_u32_endian(bytes, cursor, little) else {
            coverage = Coverage::Partial;
            limitations.push(Limitation::new(
                "truncated_macho_load_cmds",
                format!("Mach-O load commands truncated at command {idx}."),
            ));
            break;
        };
        let Some(cmdsize_u32) = read_u32_endian(bytes, cursor.saturating_add(4), little) else {
            coverage = Coverage::Partial;
            break;
        };
        let Ok(cmdsize) = usize::try_from(cmdsize_u32) else {
            coverage = Coverage::Partial;
            break;
        };
        if cmdsize < 8 {
            coverage = Coverage::Partial;
            limitations.push(Limitation::new(
                "malformed_macho_cmdsize",
                format!("Mach-O load command {idx} had invalid cmdsize {cmdsize}."),
            ));
            break;
        }
        let Some(next_cursor) = cursor.checked_add(cmdsize) else {
            coverage = Coverage::Partial;
            break;
        };
        if bytes.get(cursor..next_cursor).is_none() {
            coverage = Coverage::Partial;
            limitations.push(Limitation::new(
                "truncated_macho_load_cmds",
                format!("Mach-O load command {idx} extends beyond inspected buffer."),
            ));
            break;
        }

        match cmd {
            0x01 | 0x19 => {
                // LC_SEGMENT / LC_SEGMENT_64
                if cmdsize >= 24
                    && let Some(seg_start) = cursor.checked_add(8)
                    && let Some(seg_end) = cursor.checked_add(24)
                    && let Some(name_slice) = bytes.get(seg_start..seg_end)
                    && sections.len() < MAX_SECTIONS
                {
                    let seg_name = decode_cstr_bounded(name_slice);
                    if seg_name == "__DWARF" {
                        has_debug_info = true;
                    }
                    if !seg_name.is_empty() {
                        sections.push(seg_name);
                    }
                }
            }
            0x1D => {
                // LC_CODE_SIGNATURE
                hardening.signed_or_certs = Some(true);
            }
            0x21 | 0x2C => {
                // LC_ENCRYPTION_INFO / LC_ENCRYPTION_INFO_64 (cryptid at +16)
                if cmdsize >= 20
                    && let Some(crypt_off) = cursor.checked_add(16)
                    && let Some(cryptid) = read_u32_endian(bytes, crypt_off, little)
                {
                    if cryptid != 0 {
                        hardening.fairplay_encrypted = Some(true);
                        findings.push(Finding::new(
                            FindingSeverity::Warning,
                            "fairplay_encrypted",
                            format!(
                                "Mach-O binary has FairPlay encryption active (cryptid={cryptid})."
                            ),
                            Some(format!("offset:0x{cursor:x}")),
                        ));
                        limitations.push(Limitation::new(
                            "encrypted_fairplay",
                            "Mach-O code payload is FairPlay encrypted (cryptid != 0).",
                        ));
                    } else if hardening.fairplay_encrypted.is_none() {
                        hardening.fairplay_encrypted = Some(false);
                    }
                }
            }
            0x26 => {
                // LC_FUNCTION_STARTS
                push_unique(&mut compiler_hints, "macho_function_starts");
                findings.push(Finding::new(
                    FindingSeverity::Info,
                    "macho_function_starts",
                    "Mach-O contains LC_FUNCTION_STARTS table.",
                    Some(format!("offset:0x{cursor:x}")),
                ));
            }
            _ => {}
        }

        cursor = next_cursor;
    }

    let mut go_build_info = None;
    scan_common_hints(
        bytes,
        &sections,
        &mut compiler_hints,
        &mut findings,
        &mut go_build_info,
    );

    Some(NativeMetadata {
        kind: NativeKind::MachO,
        arch,
        bits,
        is_dotnet: false,
        has_debug_info,
        go_build_info,
        compiler_hints,
        hardening,
        sections,
        coverage,
        findings,
        limitations,
    })
}

fn inspect_macho_universal(bytes: &[u8], is_fat64: bool, nfat_arch: u32) -> Option<NativeMetadata> {
    let count = usize::try_from(nfat_arch).ok()?.min(MAX_FAT_ARCHES);
    let entry_size: usize = if is_fat64 { 32 } else { 20 };

    let mut arches = Vec::new();
    let mut coverage = Coverage::Complete;
    let mut findings = Vec::new();
    let mut limitations = Vec::new();
    let mut first_slice_meta: Option<NativeMetadata> = None;

    for idx in 0..count {
        let Some(entry_off) = idx
            .checked_mul(entry_size)
            .and_then(|d| 8usize.checked_add(d))
        else {
            coverage = Coverage::Partial;
            break;
        };
        let Some(cputype) = read_u32_be(bytes, entry_off) else {
            coverage = Coverage::Partial;
            limitations.push(Limitation::new(
                "truncated_macho_fat_header",
                format!("Mach-O Universal header truncated at slice {idx} of {count}."),
            ));
            break;
        };
        arches.push(macho_arch_name(cputype));

        let slice_offset_u64 = if is_fat64 {
            read_u64_be(bytes, entry_off.saturating_add(8))
        } else {
            read_u32_be(bytes, entry_off.saturating_add(8)).map(u64::from)
        };
        let slice_size_u64 = if is_fat64 {
            read_u64_be(bytes, entry_off.saturating_add(16))
        } else {
            read_u32_be(bytes, entry_off.saturating_add(12)).map(u64::from)
        };

        if let (Some(off_u64), Some(sz_u64)) = (slice_offset_u64, slice_size_u64) {
            let slice_opt = usize::try_from(off_u64).ok().and_then(|off| {
                let sz = usize::try_from(sz_u64).ok()?;
                let end = off.checked_add(sz)?;
                bytes.get(off..end)
            });
            if let Some(slice) = slice_opt {
                if first_slice_meta.is_none()
                    && let Some(magic_be) = read_u32_be(slice, 0)
                {
                    first_slice_meta = inspect_macho_single(slice, magic_be);
                }
            } else {
                coverage = Coverage::Partial;
            }
        }
    }

    if arches.is_empty() {
        return None;
    }

    let arch_summary = arches.join("+");
    let (bits, has_debug_info, go_build_info, compiler_hints, hardening, sections) =
        if let Some(meta) = first_slice_meta {
            findings.extend(meta.findings);
            limitations.extend(meta.limitations);
            (
                meta.bits,
                meta.has_debug_info,
                meta.go_build_info,
                meta.compiler_hints,
                meta.hardening,
                meta.sections,
            )
        } else {
            limitations.push(Limitation::new(
                "macho_universal_slices_outside_sample",
                "Mach-O Universal slices lie outside the inspected byte slice.",
            ));
            (
                0,
                false,
                None,
                Vec::new(),
                HardeningInfo::default(),
                Vec::new(),
            )
        };

    Some(NativeMetadata {
        kind: NativeKind::MachOUniversal,
        arch: arch_summary,
        bits,
        is_dotnet: false,
        has_debug_info,
        go_build_info,
        compiler_hints,
        hardening,
        sections,
        coverage,
        findings,
        limitations,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_synthetic_pe64(dll_chars: u16, has_clr: bool, has_cert: bool) -> Vec<u8> {
        let mut pe = vec![0u8; 512];
        if let Some(s) = pe.get_mut(0..2) {
            s.copy_from_slice(b"MZ");
        }
        // e_lfanew = 0x80
        if let Some(s) = pe.get_mut(0x3C..0x40) {
            s.copy_from_slice(&0x80u32.to_le_bytes());
        }
        // PE\0\0 at 0x80
        if let Some(s) = pe.get_mut(0x80..0x84) {
            s.copy_from_slice(b"PE\0\0");
        }
        // COFF at 0x84: Machine = x86_64 (0x8664), NumSections = 1, OptSize = 240
        if let Some(s) = pe.get_mut(0x84..0x86) {
            s.copy_from_slice(&0x8664u16.to_le_bytes());
        }
        if let Some(s) = pe.get_mut(0x86..0x88) {
            s.copy_from_slice(&1u16.to_le_bytes());
        }
        if let Some(s) = pe.get_mut(0x94..0x96) {
            s.copy_from_slice(&240u16.to_le_bytes());
        }
        // Optional header at 0x98 (PE32+ magic 0x020b)
        let opt = 0x98usize;
        if let Some(s) = pe.get_mut(opt..opt + 2) {
            s.copy_from_slice(&0x020bu16.to_le_bytes());
        }
        if let Some(s) = pe.get_mut(opt + 70..opt + 72) {
            s.copy_from_slice(&dll_chars.to_le_bytes());
        }
        if let Some(s) = pe.get_mut(opt + 108..opt + 112) {
            s.copy_from_slice(&16u32.to_le_bytes());
        }
        let dd = opt + 112;
        if has_cert && let Some(s) = pe.get_mut(dd + 4 * 8..dd + 4 * 8 + 8) {
            s.copy_from_slice(&[1, 0, 0, 0, 16, 0, 0, 0]);
        }
        if has_clr && let Some(s) = pe.get_mut(dd + 14 * 8..dd + 14 * 8 + 8) {
            s.copy_from_slice(&[0x20, 0x00, 0x00, 0x00, 0x48, 0x00, 0x00, 0x00]);
        }
        // Section 0 at opt + 240 = 0x188
        let sec = opt + 240;
        if let Some(s) = pe.get_mut(sec..sec + 5) {
            s.copy_from_slice(b".text");
        }
        pe
    }

    #[test]
    fn inspects_pe64_dotnet_and_hardening() {
        let pe = build_synthetic_pe64(0x4140, true, true);
        let meta = inspect_native_bytes(&pe);
        assert!(meta.is_some());
        if let Some(m) = meta {
            assert_eq!(m.kind, NativeKind::Pe);
            assert_eq!(m.arch, "x86_64");
            assert_eq!(m.bits, 64);
            assert!(m.is_dotnet);
            assert_eq!(m.hardening.aslr_or_pie, Some(true));
            assert_eq!(m.hardening.nx_or_dep, Some(true));
            assert_eq!(m.hardening.cfg, Some(true));
            assert_eq!(m.hardening.signed_or_certs, Some(true));
            assert_eq!(m.sections, vec![".text".to_string()]);
            assert!(m.compiler_hints.iter().any(|h| h == "dotnet"));
        }
    }

    #[test]
    fn inspects_elf64_pie_nx_and_relro() {
        let mut elf = vec![0u8; 256];
        if let Some(s) = elf.get_mut(0..6) {
            s.copy_from_slice(&[0x7F, b'E', b'L', b'F', 2, 1]); // ELF64 LE
        }
        if let Some(s) = elf.get_mut(16..18) {
            s.copy_from_slice(&3u16.to_le_bytes()); // ET_DYN (PIE)
        }
        if let Some(s) = elf.get_mut(18..20) {
            s.copy_from_slice(&183u16.to_le_bytes()); // aarch64
        }
        // e_phoff = 64, e_phentsize = 56, e_phnum = 2
        if let Some(s) = elf.get_mut(32..40) {
            s.copy_from_slice(&64u64.to_le_bytes());
        }
        if let Some(s) = elf.get_mut(54..56) {
            s.copy_from_slice(&56u16.to_le_bytes());
        }
        if let Some(s) = elf.get_mut(56..58) {
            s.copy_from_slice(&2u16.to_le_bytes());
        }
        // Phdr 0 @ 64: PT_GNU_STACK, flags = RW (6, non-exec)
        if let Some(s) = elf.get_mut(64..68) {
            s.copy_from_slice(&0x6474_E551u32.to_le_bytes());
        }
        if let Some(s) = elf.get_mut(68..72) {
            s.copy_from_slice(&6u32.to_le_bytes());
        }
        // Phdr 1 @ 120: PT_GNU_RELRO
        if let Some(s) = elf.get_mut(120..124) {
            s.copy_from_slice(&0x6474_E552u32.to_le_bytes());
        }

        let meta = inspect_native_bytes(&elf);
        assert!(meta.is_some());
        if let Some(m) = meta {
            assert_eq!(m.kind, NativeKind::Elf);
            assert_eq!(m.arch, "aarch64");
            assert_eq!(m.bits, 64);
            assert_eq!(m.hardening.aslr_or_pie, Some(true));
            assert_eq!(m.hardening.nx_or_dep, Some(true));
            assert_eq!(m.hardening.relro.as_deref(), Some("partial"));
        }
    }

    #[test]
    fn inspects_macho64_fairplay_and_ignores_java_class() {
        // Mach-O 64-bit LE with MH_PIE and LC_ENCRYPTION_INFO_64 (cryptid = 1).
        let mut macho = vec![0u8; 96];
        if let Some(s) = macho.get_mut(0..4) {
            s.copy_from_slice(&0xFEED_FACFu32.to_le_bytes());
        }
        if let Some(s) = macho.get_mut(4..8) {
            s.copy_from_slice(&0x0100_000Cu32.to_le_bytes()); // aarch64
        }
        if let Some(s) = macho.get_mut(16..20) {
            s.copy_from_slice(&1u32.to_le_bytes()); // ncmds = 1
        }
        if let Some(s) = macho.get_mut(20..24) {
            s.copy_from_slice(&24u32.to_le_bytes()); // sizeofcmds
        }
        if let Some(s) = macho.get_mut(24..28) {
            s.copy_from_slice(&0x0020_0000u32.to_le_bytes()); // MH_PIE
        }
        // LC_ENCRYPTION_INFO_64 @ 32: cmd=0x2C, cmdsize=24, cryptid=1 at +16
        if let Some(s) = macho.get_mut(32..36) {
            s.copy_from_slice(&0x2Cu32.to_le_bytes());
        }
        if let Some(s) = macho.get_mut(36..40) {
            s.copy_from_slice(&24u32.to_le_bytes());
        }
        if let Some(s) = macho.get_mut(48..52) {
            s.copy_from_slice(&1u32.to_le_bytes());
        }

        let meta = inspect_native_bytes(&macho);
        assert!(meta.is_some());
        if let Some(m) = meta {
            assert_eq!(m.kind, NativeKind::MachO);
            assert_eq!(m.arch, "aarch64");
            assert_eq!(m.bits, 64);
            assert_eq!(m.hardening.aslr_or_pie, Some(true));
            assert_eq!(m.hardening.fairplay_encrypted, Some(true));
            assert!(m.findings.iter().any(|f| f.code == "fairplay_encrypted"));
        }

        // Java .class file (CAFEBABE + minor=0, major=61) MUST NOT be parsed as Mach-O!
        let java_class = [0xCA, 0xFE, 0xBA, 0xBE, 0x00, 0x00, 0x00, 0x3D];
        assert!(inspect_native_bytes(&java_class).is_none());
    }
}
