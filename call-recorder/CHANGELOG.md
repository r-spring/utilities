# Changelog

## 1.0.0

- First public release.
- A **Rec Call** button in the status bar records the caller and your microphone as two tracks, then mixes them into one WAV.
- With whisper.cpp set up, each track is transcribed on your computer into one Markdown transcript that says who spoke.
- Settings for the audio device, output folder, your name, language and whisper paths.
- Commands to list audio devices and to install the Python audio package.
- The same recorder works from a terminal: `python record_call.py "Label"`.
