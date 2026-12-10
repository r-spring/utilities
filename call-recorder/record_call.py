"""Record both sides of a call on Windows, mix them, and transcribe them locally.

The caller is captured from a speaker's WASAPI loopback and you from a microphone,
at the same time, as two tracks. ffmpeg mixes them into one WAV. If whisper.cpp is
set up, each track is transcribed on its own, so the transcript knows who spoke.
"""

from __future__ import annotations

import argparse
from array import array
from datetime import datetime
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import wave

try:
    import pyaudiowpatch as pyaudio
except ImportError:  # reported in main(), so --help and the tests work without it
    pyaudio = None

APP_NAME = "call-recorder"
TARGET_RATE = 48000
SILENCE_PEAK_THRESHOLD = 32
EXIT_MISSING_DEPENDENCY = 3

DEFAULTS = {
    "device": "",
    "speaker": "",
    "mic": "",
    "outDir": "",
    "outDirRules": [],
    "myName": "Me",
    "callerName": "Caller",
    "language": "auto",
    "ffmpeg": "",
    "whisperCli": "",
    "whisperModel": "",
    "masterCommand": [],
}


class MissingDependency(RuntimeError):
    pass


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug or "call"


def expand(path: str) -> str:
    return os.path.abspath(os.path.expandvars(os.path.expanduser(path)))


def config_path() -> str:
    base = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), ".config")
    return os.path.join(base, APP_NAME, "config.json")


def load_config(path: str | None = None) -> dict:
    """Defaults, overlaid with the optional JSON config file."""
    cfg = dict(DEFAULTS)
    path = path or config_path()
    if not os.path.isfile(path):
        return cfg
    try:
        with open(path, encoding="utf-8-sig") as fh:
            data = json.load(fh)
    except (OSError, ValueError) as exc:
        raise RuntimeError(f"Could not read the config file {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise RuntimeError(f"The config file {path} must hold a JSON object.")
    cfg.update({k: v for k, v in data.items() if v is not None})
    return cfg


def resolve_out_dir(cli_out: str | None, cfg: dict, cwd: str) -> str:
    """--out wins, then the first outDirRules entry the current folder is under, then outDir."""
    if cli_out:
        return expand(cli_out)
    here = os.path.normcase(os.path.abspath(cwd))
    for rule in cfg.get("outDirRules") or []:
        under = os.path.normcase(expand(rule["under"])).rstrip(os.sep)
        if here == under or here.startswith(under + os.sep):
            return expand(rule["outDir"])
    if cfg.get("outDir"):
        return expand(cfg["outDir"])
    return os.path.join(os.path.expanduser("~"), "Documents", "Call Recordings")


def wasapi_devices(p) -> tuple[list[dict], list[dict], list[dict]]:
    """Return (speakers, loopbacks, mics) on Windows WASAPI."""
    wasapi = p.get_host_api_info_by_type(pyaudio.paWASAPI)
    api_idx = wasapi["index"]
    speakers: list[dict] = []
    loopbacks: list[dict] = []
    mics: list[dict] = []

    for i in range(p.get_device_count()):
        info = p.get_device_info_by_index(i)
        if info.get("hostApi") != api_idx:
            continue
        if info.get("isLoopbackDevice"):
            loopbacks.append(info)
        elif info.get("maxOutputChannels", 0) > 0:
            speakers.append(info)
        elif info.get("maxInputChannels", 0) > 0:
            mics.append(info)
    return speakers, loopbacks, mics


def default_device(p, kind: str) -> dict:
    wasapi = p.get_host_api_info_by_type(pyaudio.paWASAPI)
    idx = wasapi["defaultOutputDevice" if kind == "speaker" else "defaultInputDevice"]
    if idx is None or idx < 0:
        raise RuntimeError(f"Windows has no default {kind}. Name one with --{'speaker' if kind == 'speaker' else 'mic'}.")
    return p.get_device_info_by_index(idx)


def find_device(p, devices: list[dict], needle: str, kind: str) -> dict:
    """The first device whose name contains needle, or the Windows default when needle is empty."""
    if not needle:
        return default_device(p, kind)
    low = needle.lower()
    matches = [d for d in devices if low in d["name"].lower()]
    if not matches:
        names = "\n  - ".join(d["name"] for d in devices) or "(none)"
        raise RuntimeError(
            f"No WASAPI {kind} matching {needle!r} found.\nAvailable {kind}s:\n  - {names}"
        )
    return matches[0]


def find_loopback_for_speaker(p, speaker: dict, loopbacks: list[dict]) -> dict:
    try:
        lb = p.get_wasapi_loopback_analogue_by_dict(speaker)
        if lb:
            return lb
    except Exception:
        pass
    spk_name = speaker["name"].lower()
    for lb in loopbacks:
        if spk_name in lb["name"].lower():
            return lb
    names = "\n  - ".join(d["name"] for d in loopbacks) or "(none)"
    raise RuntimeError(
        f"No WASAPI loopback found for speaker {speaker['name']!r}.\nAvailable loopbacks:\n  - {names}"
    )


def print_devices(p) -> None:
    speakers, loopbacks, mics = wasapi_devices(p)
    print("Speakers (the caller is recorded from one of these):")
    for d in speakers:
        print(f"  [{d['index']:2d}] {d['name']} ({int(d['defaultSampleRate'])} Hz, {d['maxOutputChannels']} ch)")
    print("\nLoopbacks:")
    for d in loopbacks:
        print(f"  [{d['index']:2d}] {d['name']} ({int(d['defaultSampleRate'])} Hz, {d['maxInputChannels']} ch)")
    print("\nMicrophones:")
    for d in mics:
        print(f"  [{d['index']:2d}] {d['name']} ({int(d['defaultSampleRate'])} Hz, {d['maxInputChannels']} ch)")


def record_streams(
    p,
    speaker: dict,
    loopback: dict,
    mic: dict,
    caller_raw: str,
    mic_raw: str,
    duration: float | None,
) -> tuple[int, int, float]:
    """Capture loopback + mic at the same time, with a silent stream that keeps the speaker awake."""
    lb_rate = int(loopback["defaultSampleRate"])
    lb_ch = max(1, int(loopback["maxInputChannels"]))
    mic_rate = int(mic["defaultSampleRate"])
    mic_ch = max(1, int(mic["maxInputChannels"]))
    spk_rate = int(speaker["defaultSampleRate"])
    spk_ch = max(1, int(speaker["maxOutputChannels"]))

    caller_q: queue.SimpleQueue[bytes | None] = queue.SimpleQueue()
    mic_q: queue.SimpleQueue[bytes | None] = queue.SimpleQueue()
    stop_event = threading.Event()
    counts = {"caller": 0, "mic": 0}

    def caller_cb(in_data, frame_count, time_info, status):
        if in_data:
            caller_q.put(bytes(in_data))
        return (None, pyaudio.paContinue)

    def mic_cb(in_data, frame_count, time_info, status):
        if in_data:
            mic_q.put(bytes(in_data))
        return (None, pyaudio.paContinue)

    def keepalive_cb(in_data, frame_count, time_info, status):
        # A loopback delivers nothing while the speaker is idle. Playing silence keeps the
        # Windows audio engine running, so quiet stretches of the call are recorded too.
        return (b"\x00" * (frame_count * spk_ch * 2), pyaudio.paContinue)

    def drain(q: queue.SimpleQueue[bytes | None], path: str, ch: int, rate: int, key: str) -> None:
        with wave.open(path, "wb") as wf:
            wf.setnchannels(ch)
            wf.setsampwidth(2)
            wf.setframerate(rate)
            while True:
                chunk = q.get()
                if chunk is None:
                    break
                wf.writeframes(chunk)
                counts[key] += len(chunk) // (2 * ch)

    caller_writer = threading.Thread(
        target=drain, args=(caller_q, caller_raw, lb_ch, lb_rate, "caller"), daemon=True
    )
    mic_writer = threading.Thread(
        target=drain, args=(mic_q, mic_raw, mic_ch, mic_rate, "mic"), daemon=True
    )
    caller_writer.start()
    mic_writer.start()

    if duration is None:
        def wait_enter() -> None:
            try:
                input()
            except EOFError:
                pass
            stop_event.set()

        threading.Thread(target=wait_enter, daemon=True).start()

    keepalive_stream = p.open(
        format=pyaudio.paInt16,
        channels=spk_ch,
        rate=spk_rate,
        output=True,
        output_device_index=speaker["index"],
        stream_callback=keepalive_cb,
    )
    caller_stream = p.open(
        format=pyaudio.paInt16,
        channels=lb_ch,
        rate=lb_rate,
        input=True,
        input_device_index=loopback["index"],
        stream_callback=caller_cb,
    )
    mic_stream = p.open(
        format=pyaudio.paInt16,
        channels=mic_ch,
        rate=mic_rate,
        input=True,
        input_device_index=mic["index"],
        stream_callback=mic_cb,
    )

    t0 = time.monotonic()
    try:
        while not stop_event.is_set():
            elapsed = time.monotonic() - t0
            if duration is not None and elapsed >= duration:
                stop_event.set()
                break
            mins, secs = divmod(int(elapsed), 60)
            print(f"\rRecording  {mins:02d}:{secs:02d}  (press Enter or Ctrl+C to stop)", end="", flush=True)
            time.sleep(0.2)
    except KeyboardInterrupt:
        stop_event.set()
    finally:
        elapsed = time.monotonic() - t0
        print()
        for st in (mic_stream, caller_stream, keepalive_stream):
            try:
                st.stop_stream()
                st.close()
            except Exception:
                pass
        caller_q.put(None)
        mic_q.put(None)
        caller_writer.join(timeout=5)
        mic_writer.join(timeout=5)

    return counts["caller"], counts["mic"], elapsed


def run_checked(cmd: list[str], label: str) -> None:
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(
            f"{label} failed (exit {res.returncode}):\n{res.stderr.strip() or res.stdout.strip()}"
        )


def run_master_command(template: list[str], src: str, dst: str) -> None:
    """Run the user's own mastering tool: {in} and {out} in the command become the file paths."""
    cmd = [part.replace("{in}", src).replace("{out}", dst) for part in template]
    run_checked(cmd, "masterCommand")
    if not os.path.isfile(dst):
        raise RuntimeError(f"masterCommand finished but did not write {dst}")


def mix_audio(
    ffmpeg_bin: str,
    caller_raw: str,
    mic_raw: str,
    mixed_out: str,
    split_channels: bool,
) -> None:
    tracks = (
        f"[0:a]aresample={TARGET_RATE},aformat=channel_layouts=mono,dynaudnorm=f=150:g=15:p=0.9[mic];"
        f"[1:a]aresample={TARGET_RATE},aformat=channel_layouts=mono,dynaudnorm=f=150:g=15:p=0.9[caller];"
    )
    if split_channels:
        filt = tracks + "[mic][caller]amerge=inputs=2[out]"
    else:
        filt = tracks + "[mic][caller]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[out]"
    run_checked(
        [
            ffmpeg_bin,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            mic_raw,
            "-i",
            caller_raw,
            "-filter_complex",
            filt,
            "-map",
            "[out]",
            "-c:a",
            "pcm_s24le",
            mixed_out,
        ],
        "ffmpeg mix",
    )


def wav_peak_16bit(path: str) -> int:
    peak = 0
    with wave.open(path, "rb") as wf:
        while True:
            raw = wf.readframes(16384)
            if not raw:
                break
            samples = array("h")
            samples.frombytes(raw)
            if samples:
                p = max(abs(min(samples)), abs(max(samples)))
                if p > peak:
                    peak = p
    return peak


def format_mmss(ms: int) -> str:
    total_sec = max(0, ms // 1000)
    mins, secs = divmod(total_sec, 60)
    return f"{mins:02d}:{secs:02d}"


def clean_whisper_text(text: str) -> str:
    """Collapse whitespace and drop a segment that is only a sound tag such as [BLANK_AUDIO]."""
    t = re.sub(r"\s+", " ", text).strip()
    if not t:
        return ""
    if re.fullmatch(r"[\[(][^\]\)]+[\])]", t):
        return ""
    return t


def transcribe_track(
    ffmpeg_bin: str,
    whisper_cli: str,
    whisper_model: str,
    language: str,
    raw_wav: str,
    speaker_label: str,
    tmp_prefix: str,
) -> tuple[list[tuple[int, str, str]], str]:
    """Return ([(start_ms, speaker, text)], status_note) for one raw audio track."""
    peak = wav_peak_16bit(raw_wav)
    if peak < SILENCE_PEAK_THRESHOLD:
        return [], f"digital silence (peak {peak}/32767), not transcribed"

    wav_16k = f"{tmp_prefix}_16k.wav"
    json_out = f"{tmp_prefix}.json"
    try:
        run_checked(
            [
                ffmpeg_bin,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                raw_wav,
                "-ar",
                "16000",
                "-ac",
                "1",
                "-c:a",
                "pcm_s16le",
                wav_16k,
            ],
            f"ffmpeg resample 16k ({speaker_label})",
        )
        run_checked(
            [
                whisper_cli,
                "-m",
                whisper_model,
                "-l",
                language,
                "-sns",
                "-oj",
                "-of",
                tmp_prefix,
                "-f",
                wav_16k,
            ],
            f"whisper-cli ({speaker_label})",
        )
        with open(json_out, encoding="utf-8") as fh:
            data = json.load(fh)
        segments: list[tuple[int, str, str]] = []
        for item in data.get("transcription", []):
            start_ms = int(item.get("offsets", {}).get("from", 0))
            txt = clean_whisper_text(item.get("text", ""))
            if txt:
                segments.append((start_ms, speaker_label, txt))
        return segments, f"transcribed (peak {peak}/32767, {len(segments)} segments)"
    finally:
        for tmp in (wav_16k, json_out):
            if os.path.isfile(tmp):
                os.remove(tmp)


def merge_segments(segments: list[tuple[int, str, str]]) -> list[tuple[int, str, str]]:
    """Order by time and join one speaker's segments that start within two seconds of each other."""
    merged: list[tuple[int, str, str]] = []
    for start_ms, spk, txt in sorted(segments, key=lambda s: s[0]):
        if merged and merged[-1][1] == spk and (start_ms - merged[-1][0]) <= 2000:
            prev_ms, _, prev_txt = merged[-1]
            merged[-1] = (prev_ms, spk, f"{prev_txt} {txt}")
        else:
            merged.append((start_ms, spk, txt))
    return merged


def write_transcript_md(
    transcript_path: str,
    label: str,
    recorded_at: datetime,
    elapsed_s: float,
    audio_filename: str,
    loopback_name: str,
    mic_name: str,
    my_name: str,
    caller_name: str,
    caller_note: str,
    mic_note: str,
    model_name: str,
    segments: list[tuple[int, str, str]],
) -> None:
    mins, secs = divmod(int(round(elapsed_s)), 60)
    lines = [
        f"# Call Transcript: {label}",
        "",
        f"- **Date:** {recorded_at.strftime('%Y-%m-%d %H:%M:%S')}",
        f"- **Duration:** {mins:02d}:{secs:02d} ({elapsed_s:.1f}s)",
        f"- **Audio file:** `{audio_filename}`",
        f"- **Devices:** {caller_name} `{loopback_name}` | {my_name} `{mic_name}`",
        f"- **Tracks:** {my_name} ({mic_note}); {caller_name} ({caller_note})",
        f"- **Model:** whisper.cpp, `{model_name}`. A machine transcript: check exact quotes against the audio.",
        "",
        "## Transcript",
        "",
    ]
    merged = merge_segments(segments)
    if merged:
        for start_ms, spk, txt in merged:
            lines.append(f"**[{format_mmss(start_ms)}] {spk}:** {txt}")
            lines.append("")
    else:
        lines.append("*No speech detected on either track.*")
        lines.append("")

    with open(transcript_path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines))


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(
        prog="record-call",
        description="Record both sides of a call on Windows (speaker loopback + microphone), mix them, "
        "and write a speaker-labelled transcript with whisper.cpp. "
        f"Defaults come from {config_path()} when that file exists.",
    )
    ap.add_argument("label", nargs="?", default="call", help="Call label for the file names and the transcript heading")
    ap.add_argument("--list", action="store_true", help="List speakers, loopbacks and microphones, then exit")
    ap.add_argument("--config", help="Read this config file instead of the default one")
    ap.add_argument("--device", help="Part of a device name, for both speaker and microphone (default: the Windows defaults)")
    ap.add_argument("--speaker", help="Part of the speaker's name, when it differs from --device")
    ap.add_argument("--mic", help="Part of the microphone's name, when it differs from --device")
    ap.add_argument("--out", help="Output folder (default: Documents/Call Recordings)")
    ap.add_argument("--duration", type=float, help="Stop by itself after this many seconds")
    ap.add_argument("--split", action="store_true", help="Stereo file: left is you, right is the caller")
    ap.add_argument("--stems", action="store_true", help="Also keep _caller.wav and _mic.wav, one per side")
    ap.add_argument("--name", help="Your name in the transcript (default: Me)")
    ap.add_argument("--language", help="Spoken language for whisper, such as en or fr (default: auto)")
    ap.add_argument("--whisper-cli", help="Path to whisper.cpp's whisper-cli")
    ap.add_argument("--whisper-model", help="Path to a whisper.cpp ggml model file")
    ap.add_argument("--no-transcribe", action="store_true", help="Record only, no transcript")
    ap.add_argument("--no-master", dest="no_master", action="store_true", help="Skip the masterCommand from the config file")
    ap.add_argument("--open", dest="open_after", action="store_true", help="Open the transcript in VS Code when finished")
    ap.add_argument("--no-open", dest="open_after", action="store_false", help=argparse.SUPPRESS)
    ap.set_defaults(open_after=False)
    return ap.parse_args(argv)


def find_program(value: str) -> str:
    """A file path or a name on PATH, as an absolute path. Empty when it is not found."""
    if not value:
        return ""
    if os.path.isfile(expand(value)):
        return expand(value)
    return shutil.which(value) or ""


def resolve_whisper(args: argparse.Namespace, cfg: dict) -> tuple[str, str]:
    """Return (cli, model), or ("", "") when whisper is not set up. A path that is set but missing is an error."""
    if args.no_transcribe:
        return "", ""
    cli_setting = args.whisper_cli or cfg["whisperCli"]
    model = args.whisper_model or cfg["whisperModel"]
    cli = find_program(cli_setting or "whisper-cli")
    if cli_setting and not cli:
        raise RuntimeError(f"whisper-cli not found at {cli_setting}. Fix the path, or pass --no-transcribe.")
    if model and not os.path.isfile(expand(model)):
        raise RuntimeError(f"Whisper model not found at {model}. Fix the path, or pass --no-transcribe.")
    if not cli or not model:
        return "", ""
    return cli, expand(model)


def main() -> int:
    args = parse_args()
    cfg = load_config(args.config)
    if pyaudio is None:
        raise MissingDependency(
            f"PyAudioWPatch is not installed for {sys.executable}.\n"
            f'Install it with: "{sys.executable}" -m pip install PyAudioWPatch'
        )

    p = pyaudio.PyAudio()
    try:
        if args.list:
            print_devices(p)
            return 0

        ffmpeg_bin = find_program(cfg["ffmpeg"] or "ffmpeg")
        if not ffmpeg_bin:
            raise RuntimeError("ffmpeg not found. Put it on PATH, or set ffmpeg in the config file.")

        master_cmd = [] if args.no_master else list(cfg["masterCommand"] or [])
        if master_cmd:
            program = find_program(master_cmd[0])
            if not program:
                raise RuntimeError(f"masterCommand program not found: {master_cmd[0]}. Fix it, or pass --no-master.")
            master_cmd[0] = program

        whisper_cli, whisper_model = resolve_whisper(args, cfg)
        my_name = args.name or cfg["myName"]
        caller_name = cfg["callerName"]

        out_dir = resolve_out_dir(args.out, cfg, os.getcwd())
        device = args.device if args.device is not None else cfg["device"]
        speakers, loopbacks, mics = wasapi_devices(p)
        speaker = find_device(p, speakers, args.speaker or cfg["speaker"] or device, "speaker")
        loopback = find_loopback_for_speaker(p, speaker, loopbacks)
        mic = find_device(p, mics, args.mic or cfg["mic"] or device, "microphone")

        os.makedirs(out_dir, exist_ok=True)
        recorded_at = datetime.now()
        stamp = recorded_at.strftime("%Y-%m-%d_%H%M%S")
        stem = os.path.join(out_dir, f"{stamp}_{slugify(args.label)}")
        caller_raw = f"{stem}_caller_raw.wav"
        mic_raw = f"{stem}_mic_raw.wav"
        mixed_raw = f"{stem}_mixed_raw.wav"
        final_wav = f"{stem}.wav"
        transcript_md = f"{stem}-transcript.md"

        print(f"Caller (loopback): {loopback['name']}")
        print(f"Mic    (input)   : {mic['name']}")
        print(f"Audio output     : {final_wav}")
        if whisper_cli:
            print(f"Transcript       : {transcript_md}")
        elif not args.no_transcribe:
            print("Transcript       : none (whisper-cli and a model are not set up; see the README)")

        caller_frames, mic_frames, elapsed = record_streams(
            p, speaker, loopback, mic, caller_raw, mic_raw, args.duration
        )
    finally:
        p.terminate()

    print(f"Captured {elapsed:.2f}s (caller frames={caller_frames}, mic frames={mic_frames})")
    if caller_frames == 0 or mic_frames == 0:
        raise RuntimeError(
            f"Incomplete capture (caller frames={caller_frames}, mic frames={mic_frames}). Raw files kept at {stem}_*_raw.wav"
        )

    print("Mixing...")
    mix_audio(ffmpeg_bin, caller_raw, mic_raw, mixed_raw if master_cmd else final_wav, args.split)

    if master_cmd:
        print("Mastering...")
        run_master_command(master_cmd, mixed_raw, final_wav)
        if args.stems:
            run_master_command(master_cmd, caller_raw, f"{stem}_caller.wav")
            run_master_command(master_cmd, mic_raw, f"{stem}_mic.wav")
    elif args.stems:
        shutil.copyfile(caller_raw, f"{stem}_caller.wav")
        shutil.copyfile(mic_raw, f"{stem}_mic.wav")

    if whisper_cli:
        print("Transcribing both tracks with whisper-cli...")
        language = args.language or cfg["language"]
        mic_segs, mic_note = transcribe_track(
            ffmpeg_bin, whisper_cli, whisper_model, language, mic_raw, my_name, f"{stem}_mic_tmp"
        )
        caller_segs, caller_note = transcribe_track(
            ffmpeg_bin, whisper_cli, whisper_model, language, caller_raw, caller_name, f"{stem}_caller_tmp"
        )
        write_transcript_md(
            transcript_md,
            args.label,
            recorded_at,
            elapsed,
            os.path.basename(final_wav),
            loopback["name"],
            mic["name"],
            my_name,
            caller_name,
            caller_note,
            mic_note,
            os.path.splitext(os.path.basename(whisper_model))[0],
            mic_segs + caller_segs,
        )

    for tmp in (caller_raw, mic_raw, mixed_raw):
        if os.path.isfile(tmp):
            os.remove(tmp)

    print(f"Saved audio: {final_wav}")
    if args.stems:
        print(f"Saved stems: {stem}_caller.wav, {stem}_mic.wav")
    if whisper_cli:
        print(f"Saved transcript: {transcript_md}")
        if args.open_after:
            code_bin = shutil.which("code")
            if code_bin:
                subprocess.run([code_bin, transcript_md], check=False)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except MissingDependency as exc:
        print(f"Error: {exc}", file=sys.stderr)
        raise SystemExit(EXIT_MISSING_DEPENDENCY)
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        raise SystemExit(1)
