// Fixture for the Flutter integration test: two libraries, a class, a string the test
// looks for. Copied over the app `flutter create` makes (test/fixtures/mobile/flutter.sh).
import 'package:flutter/material.dart';

import 'screens/hangar.dart';

void main() => runApp(const FixtureApp());

class FixtureApp extends StatelessWidget {
  const FixtureApp({super.key});

  @override
  Widget build(BuildContext context) => const MaterialApp(title: 'Decompilator fixture', home: HangarScreen());
}
