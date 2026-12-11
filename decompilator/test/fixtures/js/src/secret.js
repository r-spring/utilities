// Obfuscated by build.mjs with javascript-obfuscator. The tests check that the
// deobfuscated result has these strings back and no _0x names left.
function checkLicense(licenseKey) {
  const expectedKey = 'DECOMPILATOR-FIXTURE-KEY';
  if (licenseKey === expectedKey) {
    return 'License accepted for the fixture';
  }
  return 'License rejected: ' + licenseKey;
}

globalThis.checkLicense = checkLicense;