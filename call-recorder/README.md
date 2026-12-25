<p align="center">
<a href="https://robertspring.ca"><img src="https://img.shields.io/badge/robertspring.ca-5B5BD6?style=for-the-badge&logo=firefoxbrowser&logoColor=white" alt="My website: robertspring.ca"></a>
<a href="https://buymeacoffee.com/r.spring"><img src="https://img.shields.io/badge/Buy_me_a_beer-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy me a beer"></a>
<a href="https://ko-fi.com/rspring"><img src="https://img.shields.io/badge/Ko--fi-FF5E5B?style=for-the-badge&logo=kofi&logoColor=white" alt="Support me on Ko-fi"></a>
<a href="https://github.com/sponsors/r-spring"><img src="https://img.shields.io/badge/Sponsor_on_GitHub-EA4AAA?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub"></a>
<a href="https://github.com/r-spring/utilities"><img src="https://img.shields.io/badge/Star_this_repo-24292F?style=for-the-badge&logo=github&logoColor=white" alt="Star this repo"></a>
</p>

# Call Recorder

![Call Recorder icon](media/icon.png)

A VS Code extension for Windows that records both sides of a call from a button in the status bar, then writes a transcript that says who spoke. Everything happens on your own computer: no account, no cloud service, no telemetry.

It works with any call you can hear through your computer: Google Voice, Meet, Teams, Zoom, a softphone, a browser tab.

## Why

I take calls in the browser while I work in VS Code, and I wanted notes I could trust afterwards. Call apps either don't record, or they send the audio to somebody's server. This records what my headset plays and what my microphone hears, keeps the two apart, and turns them into a Markdown file next to the rest of my work.

## How it works

1. Click **Rec Call** in the status bar. It turns red and counts the time.
2. Click it again to stop.
3. The recording is saved as a WAV. If whisper is set up, the transcript opens in the editor, and a **Rename** button lets you give the call a name.

Under the button:

- The caller is recorded from your speaker or headset through a Windows loopback, and you are recorded from your microphone, as two separate tracks.
- [ffmpeg](https://ffmpeg.org) evens out the two volumes and mixes them into one 48 kHz, 24-bit WAV.
- [whisper.cpp](https://github.com/ggml-org/whisper.cpp) transcribes each track on its own. That is how the transcript knows who spoke without guessing from voices.
- A track that is pure digital silence is not transcribed, so whisper does not invent words for it.

A transcript looks like this:

```markdown
# Call Transcript: Dentist

- **Date:** 2026-12-10 14:02:11
- **Duration:** 03:41 (221.4s)

## Transcript

**[00:00] Me:** Hi, I'm calling to move my appointment.

**[00:04] Caller:** Sure, what day works for you?
```

It is a machine transcript. Check exact quotes against the audio.

## What you need

- Windows 10 or 11. It records through Windows audio (WASAPI), so it does not run on macOS or Linux.
- [Python](https://www.python.org/downloads/) 3.10 or newer, with the `PyAudioWPatch` package. The extension offers to install the package the first time you record.
- [ffmpeg](https://ffmpeg.org/download.html) on your PATH.
- For transcripts: `whisper-cli.exe` from a [whisper.cpp release](https://github.com/ggml-org/whisper.cpp/releases) and a [model file](https://huggingface.co/ggerganov/whisper.cpp/tree/main) such as `ggml-large-v3-turbo.bin`. Without them, calls are still recorded.

## Install

Download `call-recorder-<version>.vsix` from the [latest release](https://github.com/r-spring/utilities/releases?q=call-recorder). In VS Code, run **Extensions: Install from VSIX...** and pick the file.

Then open Settings, search for `Call Recorder`, and fill in the two whisper paths if you want transcripts.

## Settings

All of them are optional.

| Setting | What it does | When empty |
| --- | --- | --- |
| `callRecorder.device` | Part of your headset's or sound card's name, for example `Jabra` | The Windows default speaker and microphone |
| `callRecorder.outputFolder` | Where recordings go. A relative path is inside the open workspace folder | `Documents/Call Recordings` |
| `callRecorder.yourName` | Your name in the transcript | `Me` |
| `callRecorder.language` | Language code such as `en` or `fr` | whisper detects it |
| `callRecorder.whisperCliPath` | Path to `whisper-cli.exe` | `whisper-cli` on your PATH |
| `callRecorder.whisperModelPath` | Path to a whisper.cpp model file | No transcript |
| `callRecorder.pythonPath` | Python to run the recorder with | `python` on your PATH |
| `callRecorder.splitStereo` | Stereo file: you on the left, the caller on the right | One mixed channel |
| `callRecorder.keepStems` | Also keep `_caller.wav` and `_mic.wav` | Only the mix is kept |

Not sure what your headset is called? Run **Call Recorder: List Audio Devices** from the Command Palette.

## From a terminal

The recorder is one Python file, `record_call.py`, and works without VS Code:

```powershell
python -m pip install -r requirements.txt

python record_call.py "Dentist"              # press Enter to stop
python record_call.py --list                 # show the audio devices
python record_call.py --device Jabra --stems "Insurance claim"
python record_call.py --help
```

### Config file

Defaults for both the terminal and the button can live in `%APPDATA%\call-recorder\config.json`. A VS Code setting or a command-line option wins over the file.

```json
{
  "device": "Jabra",
  "myName": "Sam",
  "language": "en",
  "python": "C:\\tools\\call-recorder\\.venv\\Scripts\\python.exe",
  "whisperCli": "C:\\tools\\whisper\\whisper-cli.exe",
  "whisperModel": "C:\\tools\\whisper\\ggml-large-v3-turbo.bin",
  "outDir": "D:\\Calls",
  "outDirRules": [
    { "under": "D:\\Work\\ClientA", "outDir": "D:\\Work\\ClientA\\calls" }
  ],
  "masterCommand": ["C:\\tools\\mytool.exe", "convert", "{in}", "{out}", "--normalize"]
}
```

- `outDirRules` sends a call to a project's own folder when you record from inside that project.
- `masterCommand` hands the finished mix to an audio tool of your own. `{in}` and `{out}` become the file paths.
- Other keys: `speaker` and `mic` (when they are two different devices), `callerName`, `ffmpeg`.

## Tell people you are recording

Laws about recording calls differ from place to place. Some places need only your own consent, others need everyone's. Find out what applies to you and to the person you are calling, and when in doubt, say so at the start of the call.

## License

MIT. See [LICENSE](LICENSE).
