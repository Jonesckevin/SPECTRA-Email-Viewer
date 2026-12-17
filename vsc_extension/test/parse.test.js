'use strict';
/** Minimal zero-dependency test runner for the SPECTRA parsers. */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseEmlBuffer, splitMbox, renderPreview } = require('../src/parse');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok - ${name}`);
  } catch (err) {
    console.error(`  FAIL - ${name}\n    ${err.message}`);
    process.exitCode = 1;
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spectra-test-'));

// --- EML -----------------------------------------------------------------

test('parses a simple plain-text EML', () => {
  const eml = Buffer.from(
    'From: alice@example.com\r\nTo: bob@example.org\r\nSubject: Test message\r\nDate: Tue, 15 Dec 2026 10:00:00 -0500\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello world body.'
  );
  const msg = parseEmlBuffer(eml);
  assert.strictEqual(msg.subject, 'Test message');
  assert.ok(msg.from.includes('alice@example.com'));
  assert.ok(msg.text.includes('Hello world body.'));
});

test('decodes RFC 2047 encoded-word subjects', () => {
  const eml = Buffer.from(
    'Subject: =?UTF-8?B?SGVsbG8gV29ybGQ=?=\r\n\r\nbody'
  );
  assert.strictEqual(parseEmlBuffer(eml).subject, 'Hello World');
});

test('parses multipart/alternative EML and prefers HTML', () => {
  const eml = Buffer.from(
    [
      'From: a@b.c',
      'Subject: Multi',
      'Content-Type: multipart/alternative; boundary="BOUND1"',
      '',
      '--BOUND1',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'plain part',
      '--BOUND1',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<html><body><b>html part</b></body></html>',
      '--BOUND1--',
      ''
    ].join('\r\n')
  );
  const msg = parseEmlBuffer(eml);
  assert.ok(msg.html && msg.html.includes('<b>html part</b>'), 'html extracted');
});

test('parses nested multipart (mixed > alternative) with base64 parts', () => {
  // Simulate: multipart/mixed containing a multipart/alternative with base64-encoded text.
  const b64Text = Buffer.from('decoded body text').toString('base64');
  const b64Html = Buffer.from('<html><body>decoded html</body></html>').toString('base64');
  const eml = Buffer.from(
    [
      'From: a@b.c',
      'Subject: Nested',
      'Content-Type: multipart/mixed; boundary="OUTER"',
      '',
      '--OUTER',
      'Content-Type: multipart/alternative; boundary="INNER"',
      '',
      '--INNER',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      b64Text,
      '--INNER',
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      b64Html,
      '--INNER--',
      '--OUTER--',
      ''
    ].join('\r\n')
  );
  const msg = parseEmlBuffer(eml);
  assert.ok(msg.text.includes('decoded body text'), 'nested plain decoded');
  assert.ok(msg.html && msg.html.includes('decoded html'), 'nested html decoded');
  assert.strictEqual(msg.decodedFromBase64, true, 'base64 flag set');
});

test('decodes base64 body and flags it', () => {
  const body = Buffer.from('secret payload').toString('base64');
  const eml = Buffer.from(
    `Subject: B64\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${body}`
  );
  const msg = parseEmlBuffer(eml);
  assert.ok(msg.text.includes('secret payload'));
  assert.strictEqual(msg.decodedFromBase64, true);
});

test('plain (non-base64) body is not flagged', () => {
  const eml = Buffer.from(
    'Subject: Plain\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nhello'
  );
  assert.strictEqual(parseEmlBuffer(eml).decodedFromBase64, false);
});

// --- MBOX -------------------------------------------------------------------

test('splits and parses an mbox file', () => {
  const mboxPath = path.join(tmp, 'sample.mbox');
  fs.writeFileSync(mboxPath, [
    'From alice@example.com Tue Dec 15 10:00:00 2026',
    'Subject: First\r\nFrom: a@x.com\r\n\r\nBody one.\r\n',
    '\n',
    'From bob@example.org Wed Dec 16 11:00:00 2026',
    'Subject: Second\r\nFrom: b@y.com\r\n\r\nBody two.\r\n'
  ].join('\n'));

  const { parseFile } = require('../src/parse');
  const parsed = parseFile(mboxPath);
  assert.strictEqual(parsed.type, 'mbox');
  assert.strictEqual(parsed.data.length, 2);
  const first = parsed.data[0];
  assert.ok(first.subject.includes('First'));
});

test('renderPreview produces HTML for eml', () => {
  const emlPath = path.join(tmp, 'x.eml');
  fs.writeFileSync(emlPath, 'Subject: Render me\r\nFrom: f@t.com\r\n\r\nhi');
  const html = renderPreview(emlPath);
  assert.ok(html.includes('Render me'));
});

console.log(`\n${passed} tests passed`);