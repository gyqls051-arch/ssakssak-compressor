'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildReportUrl, openReport } = require('../electron/report-link');

const URL_105 = 'https://www.ssakkimchi.com/report.html#v=1&app=compressor&av=1.0.5';

test('report link carries only the app name and version, after #', () => {
  assert.equal(buildReportUrl('1.0.5'), URL_105);
});

test('opening the report page sends nothing else and copies only when the browser fails', async () => {
  const opened = [];
  const copied = [];
  assert.equal(await openReport({ version: '1.0.5', open: async (u) => { opened.push(u); }, copy: (t) => copied.push(t) }), 'opened');
  assert.deepEqual(opened, [URL_105]);
  assert.equal(copied.length, 0);

  const fail = async () => { throw new Error('no browser'); };
  assert.equal(await openReport({ version: '1.0.5', open: fail, copy: (t) => copied.push(t) }), 'copied');
  assert.ok(copied[0].includes(URL_105));
  assert.equal(await openReport({ version: '1.0.5', open: fail, copy: () => { throw new Error('busy'); } }), 'failed');
});
