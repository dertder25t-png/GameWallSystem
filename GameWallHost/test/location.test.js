'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validLocation, parseDetected, parseTyped, describe } = require('../src/location');

test('only real coordinates count as a location', () => {
  assert.deepEqual(validLocation(33.749, -84.388, 26000), { latitude: 33.749, longitude: -84.388, accuracy: 26000 });
  assert.equal(validLocation(91, 0), null);
  assert.equal(validLocation(10, 181), null);
  assert.equal(validLocation(0, 0), null, 'what broken location sources report');
  assert.equal(validLocation('abc', 5), null);
  assert.equal(validLocation(null, null), null);
  assert.equal(validLocation(10, 10, -5).accuracy, 1000, 'bad accuracy gets a sensible default');
});

test("the location service's answer is read correctly", () => {
  assert.deepEqual(parseDetected('33.749000 -84.388000 26000\n'), { latitude: 33.749, longitude: -84.388, accuracy: 26000 });
  assert.equal(parseDetected('NO_LOCATION'), null);
  assert.equal(parseDetected(''), null);
});

test('typed or pasted locations are understood', () => {
  const atlanta = { latitude: 33.749, longitude: -84.388, accuracy: 100 };
  assert.deepEqual(parseTyped('33.749, -84.388'), atlanta);
  assert.deepEqual(parseTyped(' 33.749 -84.388 '), atlanta);
  assert.deepEqual(parseTyped('https://www.google.com/maps/place/Home/@33.749,-84.388,15z'), atlanta);
  assert.deepEqual(parseTyped('https://maps.apple.com/?ll=33.749,-84.388'), atlanta);
  assert.equal(parseTyped('Atlanta, GA'), null);
  assert.equal(parseTyped('133.7, 20'), null);
  assert.equal(parseTyped(''), null);
});

test('the tray says what location the screens get', () => {
  assert.match(describe(undefined), /looking/);
  assert.match(describe({ mode: 'auto', latitude: 33.7, longitude: -84.3, accuracy: 26000 }), /automatic \(within 26 km\)/);
  assert.match(describe({ mode: 'auto', latitude: 33.7, longitude: -84.3, accuracy: 40 }), /within 1 km/);
  assert.match(describe({ mode: 'manual', latitude: 33.7, longitude: -84.3 }), /set by hand/);
  assert.match(describe({ mode: 'manual' }), /not set/);
  assert.match(describe({ mode: 'off', latitude: 33.7, longitude: -84.3 }), /off/);
});
