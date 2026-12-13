import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startupReport } from '../scripts/desktop-startup-report.ts';

test('startup reporting separates launchers, test windows, duplicate marks and missing phases', async () => {
  const lines = [
    {lifecycle:'desktop_startup',window_shown_ms:1},
    {lifecycle:'desktop_interactive',startup_id:'a',isolated:false,phase:'editable',shortcut_elapsed_ms:500,elapsed_ms:380},
    {lifecycle:'desktop_startup',startup_id:'b',isolated:false,window_shown_ms:100,shortcut_offset_ms:null},
    {lifecycle:'desktop_startup',startup_id:'a',isolated:false,window_shown_ms:230,shortcut_offset_ms:120},
    {lifecycle:'desktop_startup',startup_id:'c',isolated:false,window_shown_ms:100,shortcut_offset_ms:0},
    {lifecycle:'desktop_interactive',startup_id:'a',isolated:false,phase:'editable',shortcut_elapsed_ms:1000},
    {lifecycle:'desktop_startup',startup_id:'d',isolated:true,window_shown_ms:7,shortcut_offset_ms:null},
  ].map(row => JSON.stringify(row));
  lines.push('{"startup_id":"truncated"');
  const report = await startupReport(lines);
  assert.equal(report.shortcut.launches,2);
  assert.deepEqual(report.shortcut.window, {samples:2,median_ms:225,p95_ms:350});
  assert.deepEqual(report.shortcut.editable, {samples:1,median_ms:500,p95_ms:500});
  assert.deepEqual(report.shortcut.button_ready, {samples:0});
  assert.equal(report.native.launches,1);
  assert.deepEqual((await startupReport(lines,true)).native.window, {samples:1,median_ms:7,p95_ms:7});
});
