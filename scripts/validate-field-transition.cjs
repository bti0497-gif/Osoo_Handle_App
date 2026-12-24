const { strict: assert } = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { allowElectron } = require('../electron/fieldTransition.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'osoo-switch-'));
const state = path.join(root, 'Osoo_FieldApp_DotNet', 'active-app.txt');
const exe = path.join(root, 'Osoo Handle App.exe');
assert.ok(allowElectron(root, exe));
assert.equal(fs.readFileSync(path.join(root,'Osoo_Handle_App','runtime','transition-v1.txt'),'utf8'), exe);
fs.mkdirSync(path.dirname(state));
for (const mode of ['dotnet', '', 'malformed', 'electron']) {
  fs.writeFileSync(state, mode);
  assert.equal(allowElectron(root, exe), mode === 'electron');
}
console.log('PASS: Electron registration, .NET block, invalid state and explicit return.');
