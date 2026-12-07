'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const context = {};
context.globalThis = context;
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'extension', 'auto-close.js'), 'utf8'), context);

const matches = (patterns, url) => context.urlMatchesAutoClose(url, context.parseAutoCloseUrlPatterns(patterns).patterns);
const TEAMS = 'https://teams.microsoft.com/dl/launcher/launcher.html?url=%2F_%23%2Fl%2Fmessage&type=message&directDl=true';

test('schemeless patterns match http and https and any longer URL, ignoring case', () => {
  const rule = 'teams.microsoft.com/dl/launcher/launcher.html';
  assert.equal(matches(rule, TEAMS), true);
  assert.equal(matches(rule, 'http://TEAMS.microsoft.com/DL/launcher/launcher.html'), true);
  assert.equal(matches(rule, 'https://teams.microsoft.com/_#/conversations'), false);
  assert.equal(matches(rule, 'https://evil.example/?next=teams.microsoft.com/dl/launcher/launcher.html'), false);
  assert.equal(matches(rule, 'https://teams.microsoft.com.evil.example/dl/launcher/launcher.html'), false);
});

test('a wildcard in the host stays inside the host; one in the path crosses segments', () => {
  assert.equal(matches('*.zoom.us/j/', 'https://us02web.zoom.us/j/12345?pwd=x'), true);
  assert.equal(matches('*.zoom.us/j/', 'https://evil.example/a.zoom.us/j/1'), false);
  assert.equal(matches('*.zoom.us/j/', 'https://zoom.us/j/1'), false);
  assert.equal(matches('example.com/*/launch', 'https://example.com/a/b/launch'), true);
  assert.equal(matches('https://example.com/', 'http://example.com/'), false);
  assert.equal(matches('*://example.com/', 'http://example.com/'), true);
});

test('comments, blanks, and over-broad or invalid lines are ignored and counted', () => {
  const { patterns, ignored } = context.parseAutoCloseUrlPatterns(
    '# launchers\n\n  teams.microsoft.com/dl/launcher/  \n*\nhttps://*\n*.*\nab'
  );
  assert.equal(patterns.length, 1);
  assert.equal(ignored, 4);
  assert.equal(context.urlMatchesAutoClose('https://anything.example/', patterns), false);
  assert.equal(context.parseAutoCloseUrlPatterns(undefined).patterns.length, 0);
});

test('regex metacharacters in patterns are matched literally', () => {
  assert.equal(matches('example.com/a+b(1)', 'https://example.com/a+b(1)'), true);
  assert.equal(matches('example.com/a.b', 'https://example.com/axb'), false);
});

test('delays outside 1 to 3600 seconds fall back to 10', () => {
  assert.equal(context.normalizeAutoCloseDelay(45), 45);
  assert.equal(context.normalizeAutoCloseDelay('3600'), 3600);
  for (const bad of [0, -5, 3601, 'abc', undefined, null, NaN]) {
    assert.equal(context.normalizeAutoCloseDelay(bad), 10, String(bad));
  }
});
