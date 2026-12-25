// Pulse-oximeter Bluetooth parsers (public/oximeter.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sfloat, parsePlx, parseBerry } from '../public/oximeter.js';

test('IEEE-11073 SFLOAT decoding', () => {
  assert.equal(sfloat(0x0061), 97);            // exponent 0, mantissa 97
  assert.equal(sfloat(0xf3c9), 96.9);          // exponent −1, mantissa 969
  assert.equal(sfloat(0x07ff), null);          // NaN
  assert.equal(sfloat(0x0ff6), -10);          // negative mantissa (0xff6 = −10)
});

test('PLX measurement: flags, SpO₂, pulse rate', () => {
  const dv = new DataView(new Uint8Array([0x00, 0x61, 0x00, 0x48, 0x00]).buffer); // 97 %, 72 bpm
  assert.deepEqual(parsePlx(dv), { spo2: 97, pr: 72 });
  assert.equal(parsePlx(new DataView(new Uint8Array([0, 0xff, 0x07, 0, 0]).buffer)), null); // SpO₂ NaN → no reading
});

test('BerryMed packets: sync bit, pulse bit 7, split across notifications', () => {
  // packet: [sync|…, …, pr-bit7 in bit6, pr low 7 bits, spo2]
  const p1 = [0x80, 0x10, 0x00, 72, 98];          // 98 %, 72 bpm
  const p2 = [0x81, 0x10, 0x40, 2, 95];           // pulse 128 + 2 = 130 bpm, 95 %
  const bad = [0x80, 0x10, 0x00, 70, 127];        // 127 = no finger
  const a = parseBerry([...p1, ...p2.slice(0, 2)]);
  assert.deepEqual(a.readings, [{ spo2: 98, pr: 72 }]);
  const b = parseBerry([...p2.slice(2), ...bad], a.rest);
  assert.deepEqual(b.readings, [{ spo2: 95, pr: 130 }]);
  assert.deepEqual(parseBerry([0x12, 0x34, ...p1]).readings, [{ spo2: 98, pr: 72 }]); // resyncs after junk
});
