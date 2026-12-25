// A tiny React Native style bundle: Metro's __d / __r module system and two modules.
// Compiled to Hermes bytecode in CI by every Hermes release the disassembler supports.
var __modules = {};
var __d = function (factory, moduleId, dependencyMap) {
  __modules[moduleId] = { factory: factory, deps: dependencyMap, exports: {}, ready: false };
};
var __r = function (moduleId) {
  var m = __modules[moduleId];
  if (!m.ready) {
    m.ready = true;
    m.factory(this, __r, null, null, m, m.exports, m.deps);
  }
  return m.exports;
};

__d(function (global, _$$_REQUIRE, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap) {
  function greet(name) {
    return 'hello from module one, ' + name;
  }
  function classify(n) {
    switch (n) {
      case 40: return 'forty';
      case 41: return 'forty-one';
      case 42: return 'the answer';
      case 43: return 'forty-three';
      case 44: return 'forty-four';
      case 45: return 'forty-five';
      default: return 'other';
    }
  }
  var config = { title: 'Decompilator', answer: 42, enabled: true, ratio: 1.5 };
  var list = [1, 2, 3, 'four', null, false];
  var result;
  try {
    result = _$$_REQUIRE(_dependencyMap[0]).run(config.answer);
  } catch (e) {
    result = 'failed: ' + e;
  }
  module.exports = { greet: greet, classify: classify, config: config, list: list, result: result };
}, 0, [1]);

__d(function (global, _$$_REQUIRE, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap) {
  exports.run = function run(n) {
    return 'module two runs with ' + n;
  };
}, 1, []);

__r(0);
