import 'package:flutter/material.dart';

class HangarScreen extends StatefulWidget {
  const HangarScreen({super.key});

  @override
  State<HangarScreen> createState() => _HangarScreenState();
}

class _HangarScreenState extends State<HangarScreen> {
  int _launches = 0;

  void _launch() => setState(() => _launches++);

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const Text('Hangar')),
        body: Center(child: Text('Rockets launched: $_launches')),
        floatingActionButton: FloatingActionButton(onPressed: _launch, tooltip: 'Tap to launch the rocket', child: const Icon(Icons.rocket_launch)),
      );
}
