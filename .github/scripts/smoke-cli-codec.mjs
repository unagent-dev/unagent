// Resolve exactly as the installed daemon would, not from the build workspace.
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const sharp = createRequire(realpathSync(resolve(process.argv[2], 'dist/daemon.mjs')))('sharp');
const pixels = Buffer.from([255, 0, 0, 0, 255, 0]);
const png = await sharp(pixels, { raw: { width: 2, height: 1, channels: 3 } }).png().toBuffer();
const webp = await sharp(png).webp({ lossless: true }).toBuffer();
const { data, info } = await sharp(webp).raw().toBuffer({ resolveWithObject: true });
assert.deepEqual([info.width, info.height, info.channels], [2, 1, 3]);
assert.deepEqual(data, pixels);
