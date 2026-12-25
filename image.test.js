import test from 'node:test';
import assert from 'node:assert/strict';
import { isAnimated } from './public/image.js';

const chunk = (type, data = '') => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, Buffer.from(type + data), Buffer.alloc(4)]);
};
const png = (...chunks) => Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), ...chunks]);
const webp = (kind, flags) => Buffer.from(`RIFF\0\0\0\0WEBP${kind}\x0a\0\0\0${String.fromCharCode(flags)}\0\0\0ANIM`, 'latin1');

test('only real animations skip the step that removes hidden data', () => {
  assert.equal(isAnimated(Buffer.from('GIF89a')), true);
  assert.equal(isAnimated(webp('VP8X', 2)), true);
  assert.equal(isAnimated(png(chunk('IHDR', 'x'.repeat(13)), chunk('acTL', '12345678'), chunk('IDAT'))), true);

  assert.equal(isAnimated(Buffer.from('\xff\xd8\xff\xe1 ANIMALS acTL', 'latin1')), false);
  assert.equal(isAnimated(webp('VP8X', 8)), false);
  assert.equal(isAnimated(webp('VP8 ', 2)), false);
  assert.equal(isAnimated(png(chunk('IHDR', 'x'.repeat(13)), chunk('tEXt', 'acTL ANIM'), chunk('IDAT'))), false);
  assert.equal(isAnimated(new Uint8Array()), false);
});
