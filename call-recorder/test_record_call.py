"""Tests for the parts of record_call.py that need no audio device: python -m unittest"""

import json
import os
import tempfile
import unittest

import record_call as rc


class ConfigTests(unittest.TestCase):
    def test_missing_file_gives_defaults(self):
        cfg = rc.load_config(os.path.join(tempfile.gettempdir(), "no-such-call-recorder-config.json"))
        self.assertEqual(cfg, rc.DEFAULTS)

    def test_file_overrides_defaults(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "config.json")
            with open(path, "w", encoding="utf-8") as fh:
                json.dump({"myName": "Sam", "language": "fr", "device": None}, fh)
            cfg = rc.load_config(path)
        self.assertEqual(cfg["myName"], "Sam")
        self.assertEqual(cfg["language"], "fr")
        self.assertEqual(cfg["device"], "")
        self.assertEqual(cfg["callerName"], "Caller")

    def test_bad_json_names_the_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "config.json")
            with open(path, "w", encoding="utf-8") as fh:
                fh.write("{not json")
            with self.assertRaises(RuntimeError) as caught:
                rc.load_config(path)
        self.assertIn(path, str(caught.exception))


class OutDirTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.realpath(self.tmp.name)
        self.project = os.path.join(self.root, "project")
        self.cfg = dict(rc.DEFAULTS)
        self.cfg["outDir"] = os.path.join(self.root, "everything")
        self.cfg["outDirRules"] = [
            {"under": self.project, "outDir": os.path.join(self.project, "calls")}
        ]

    def test_flag_wins(self):
        out = rc.resolve_out_dir(os.path.join(self.root, "x"), self.cfg, self.project)
        self.assertEqual(out, os.path.join(self.root, "x"))

    def test_rule_applies_inside_its_folder(self):
        for cwd in (self.project, os.path.join(self.project, "deep", "er")):
            self.assertEqual(rc.resolve_out_dir(None, self.cfg, cwd), os.path.join(self.project, "calls"))

    def test_rule_ignores_a_sibling_with_the_same_prefix(self):
        out = rc.resolve_out_dir(None, self.cfg, self.project + "-other")
        self.assertEqual(out, os.path.join(self.root, "everything"))

    def test_default_is_documents(self):
        out = rc.resolve_out_dir(None, dict(rc.DEFAULTS), self.root)
        self.assertEqual(out, os.path.join(os.path.expanduser("~"), "Documents", "Call Recordings"))


class TranscriptTests(unittest.TestCase):
    def test_slugify(self):
        self.assertEqual(rc.slugify("Dentist: Dr. O'Neil"), "dentist-dr-o-neil")
        self.assertEqual(rc.slugify("!!!"), "call")

    def test_sound_tags_are_dropped(self):
        self.assertEqual(rc.clean_whisper_text(" [BLANK_AUDIO] "), "")
        self.assertEqual(rc.clean_whisper_text("(music)"), "")
        self.assertEqual(rc.clean_whisper_text("  hello   there "), "hello there")

    def test_segments_merge_per_speaker_in_time_order(self):
        merged = rc.merge_segments(
            [
                (5000, "Caller", "Hi."),
                (0, "Me", "Hello,"),
                (1500, "Me", "it's me."),
                (9000, "Me", "Later."),
            ]
        )
        self.assertEqual(
            merged,
            [(0, "Me", "Hello, it's me."), (5000, "Caller", "Hi."), (9000, "Me", "Later.")],
        )

    def test_master_command_fills_in_the_paths(self):
        calls = []
        original = rc.run_checked
        rc.run_checked = lambda cmd, label: calls.append(cmd)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                dst = os.path.join(tmp, "out.wav")
                open(dst, "wb").close()
                rc.run_master_command(["tool", "convert", "{in}", "{out}", "--loud"], "in.wav", dst)
        finally:
            rc.run_checked = original
        self.assertEqual(calls, [["tool", "convert", "in.wav", dst, "--loud"]])


if __name__ == "__main__":
    unittest.main()
