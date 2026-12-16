// Import only: no camera enumeration/open, serial connection, MEMS, or server.
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const assert = require('node:assert/strict');
const load = createRequire(resolve(process.argv[2], 'package.json'));
const core = load('core');
for (const name of ['Aravis', 'Controller', 'Vision', 'Tracker', 'Regression', 'Geometry', 'Log', 'Shm', 'Pipe', 'Topology']) {
    assert.ok(load('core/' + name), name);
}
assert.ok(core.__origin__.includes(`electron-${process.versions.electron}-${process.arch}`));
load(core.__origin__.replace(/\.node$/, '-shm-reader.node'));
assert.equal(typeof load('serialport').SerialPort, 'function');
assert.ok(load('usb').usb);
for (const name of ['createServer', 'push', 'subscribe']) assert.equal(typeof load('telecanvas')[name], 'function', `telecanvas.${name}`);
for (const name of ['mountView', 'TeleCanvasClient']) assert.equal(typeof load('telecanvas/view')[name], 'function', `telecanvas/view.${name}`);
assert.ok(load('@mcap/core'));
console.log(JSON.stringify({ result: 'PASS', electron: process.versions.electron, platform: process.platform, arch: process.arch, core: core.__origin__, smoke: 'imports only; no hardware opened' }));
