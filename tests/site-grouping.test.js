'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const context = { URL };
context.globalThis = context;
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'extension', 'site-grouping.js'), 'utf8'), context);

const tab = (id, url, extra = {}) => ({ id, url, ...extra });
const group = tabs => JSON.parse(JSON.stringify(context.groupTabsBySite(tabs)));

test('subdomains of one site share a group, including two-label suffixes', () => {
  assert.deepEqual(group([
    tab(1, 'https://www.example.co.uk/a'),
    tab(2, 'https://docs.example.co.uk/b'),
    tab(3, 'https://other.co.uk/'),
    tab(4, 'https://api.example.com/'),
    tab(5, 'https://example.com/'),
  ]), [
    { groupName: 'example.co.uk', tabIndices: [1, 2] },
    { groupName: 'other.co.uk', tabIndices: [3] },
    { groupName: 'example.com', tabIndices: [4, 5] },
  ]);
});

test('well-known sites share a topic only when at least two tabs match', () => {
  const result = group([
    tab(1, 'https://github.com/a'),
    tab(2, 'https://stackoverflow.com/q'),
    tab(3, 'https://www.youtube.com/watch'),
  ]);
  assert.deepEqual(result, [
    { groupName: 'Code', tabIndices: [1, 2] },
    { groupName: 'youtube.com', tabIndices: [3] },
  ]);
});

test('a lone tab follows the tab that opened it, and the rest collect in Other', () => {
  const result = group([
    tab(10, 'https://example.com/a'),
    tab(11, 'https://example.com/b'),
    tab(12, 'https://random-blog.example.org/', { openerTabId: 10 }),
    tab(13, 'https://one.test/'),
    tab(14, 'https://two.test/'),
  ]);
  assert.deepEqual(result, [
    { groupName: 'example.com', tabIndices: [1, 2, 3] },
    { groupName: 'Other', tabIndices: [4, 5] },
  ]);
});

test('a single leftover tab keeps its own site name; IPs and non-web tabs are handled', () => {
  assert.deepEqual(group([
    tab(1, 'https://one.test/'),
    tab(2, 'chrome://extensions'),
    tab(3, 'http://192.168.1.5:3000/x'),
    tab(4, 'http://192.168.1.5:3000/y'),
  ]), [
    { groupName: 'one.test', tabIndices: [1] },
    { groupName: '192.168.1.5', tabIndices: [3, 4] },
  ]);
});
