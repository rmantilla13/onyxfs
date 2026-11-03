// What POST /api/files takes from a client (lib/file-record.js). The route
// used to spread the whole body into createFile, which honours createdAt,
// updatedAt and contentHash — so a client could backdate a file or claim a
// hash, and be counted a duplicate of something it is not.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { parseFileRecord, FILE_VISIBILITIES, fileDate } = await import('../lib/file-record.js');

const base = { url: 'https://bucket.example/files/a.jpg', storage: 's3', storageKey: 'files/a.jpg', name: 'a.jpg' };

describe('parseFileRecord', () => {
  test('fields the server decides never pass through', () => {
    const { record } = parseFileRecord({
      ...base,
      createdBy: 'someone-else@example.com',
      createdAt: 1, updatedAt: 1,
      contentHash: 'deadbeef',
      id: 'chosen-id', seq: 1, version: 99,
      deletedAt: 5, trashKey: '_trash/x',
      thumbnailUrl: 'https://evil.example/x.jpg',
    });
    for (const k of ['createdBy', 'createdAt', 'updatedAt', 'contentHash', 'id', 'seq', 'version', 'deletedAt', 'trashKey', 'thumbnailUrl']) {
      assert.equal(k in record, false, `${k} reached the record`);
    }
  });

  test('visibility is org or owner, org by default', () => {
    assert.deepEqual(FILE_VISIBILITIES, ['org', 'owner']);
    assert.equal(parseFileRecord(base).record.visibility, 'org');
    assert.equal(parseFileRecord({ ...base, visibility: 'owner' }).record.visibility, 'owner');
    // 'custom' needs a list of people, which only the ACL route carries.
    for (const v of ['custom', 'public', '', 'ORG']) {
      assert.match(parseFileRecord({ ...base, visibility: v }).error || '', /Visibility/, String(v));
    }
  });

  test('an S3 row needs its key, and the key cannot be ours', () => {
    assert.match(parseFileRecord({ ...base, storageKey: undefined }).error, /storage key/);
    assert.match(parseFileRecord({ ...base, storageKey: '_thumbs/x.webp' }).error, /Not a file key/);
    assert.match(parseFileRecord({ ...base, storageKey: '_trash/f1/files/a.jpg' }).error, /Not a file key/);
  });

  test('a url is required and storage is s3 or blob', () => {
    assert.match(parseFileRecord({ ...base, url: '' }).error, /URL/);
    assert.match(parseFileRecord({ ...base, storage: 'ftp' }).error, /storage/i);
    assert.equal(parseFileRecord({ url: 'https://blob.example/a' }).record.storage, 'blob');
  });

  test('size is a whole, non-negative number of bytes', () => {
    assert.equal(parseFileRecord({ ...base, size: '2048' }).record.size, 2048);
    assert.equal(parseFileRecord({ ...base }).record.size, null);
    assert.match(parseFileRecord({ ...base, size: -1 }).error, /Size/);
    assert.match(parseFileRecord({ ...base, size: 'lots' }).error, /Size/);
  });

  test('not an object is a bad request', () => {
    for (const b of [null, [], 'x', 7]) assert.equal(parseFileRecord(b).error, 'Bad request');
  });
});

// The whitelist is also what reaches uploadFields, so a preview key it leaves
// out is silently dropped: a video uploaded without its player poster.
describe('parseFileRecord keeps the preview keys uploadFields checks', async () => {
  const { uploadFields } = await import('../lib/media.js');
  const thumb = '_thumbs/3f2b8c1e-0d4a-4a53-9a0e-2b7c5d1f6e90.webp';
  const poster = '_thumbs/7a1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b.poster.webp';

  test('a player poster uploaded with its thumbnail is recorded', () => {
    const { record } = parseFileRecord({ ...base, name: 'a.mp4', mime: 'video/mp4', thumbnailKey: thumb, posterKey: poster });
    const fields = uploadFields(record);
    assert.equal(fields.thumbnailKey, thumb);
    assert.equal(fields.posterKey, poster);
  });

  test('a poster key that is not one is still refused', () => {
    const { record } = parseFileRecord({ ...base, name: 'a.mp4', thumbnailKey: thumb, posterKey: 'drives/finance/salaries.pdf' });
    assert.equal(uploadFields(record).posterKey, null);
  });
});

describe('parseFileRecord keeps the thumbnail sizes uploadFields checks', async () => {
  const { uploadFields } = await import('../lib/media.js');
  const thumb = '_thumbs/3f2b8c1e-0d4a-4a53-9a0e-2b7c5d1f6e90.webp';

  test('the sizes uploaded with a thumbnail are recorded', () => {
    const { record } = parseFileRecord({ ...base, thumbnailKey: thumb, thumbSizes: ['sm', 'xs'] });
    assert.deepEqual(uploadFields(record).thumbSizes, ['sm', 'xs']);
  });

  test('sizes that are not ours are refused', () => {
    const { record } = parseFileRecord({ ...base, thumbnailKey: thumb, thumbSizes: ['huge', '../x'] });
    const sizes = uploadFields(record).thumbSizes;
    assert.ok(!sizes || !sizes.length, `got ${JSON.stringify(sizes)}`);
  });
});

describe('the file’s own dates', () => {
  const NOW = Date.parse('2026-09-26T12:00:00Z');

  test('epoch milliseconds, as a number or a string of one, rounded', () => {
    assert.equal(fileDate(Date.parse('2026-09-05T10:00:00Z'), NOW), Date.parse('2026-09-05T10:00:00Z'));
    assert.equal(fileDate('1788604800000', NOW), 1788604800000);
    assert.equal(fileDate(1788604800000.6, NOW), 1788604800001);
    assert.equal(fileDate(NOW + 23 * 3600_000, NOW), NOW + 23 * 3600_000, 'a clock a little ahead');
  });

  test('anything that could not be a real date is dropped, not refused', () => {
    for (const bad of [null, undefined, '', 0, -1, NaN, Infinity, true, 'yesterday', '2026-09-05', {}, [1], NOW + 25 * 3600_000]) {
      assert.equal(fileDate(bad, NOW), null, JSON.stringify(bad));
    }
  });

  test('Finder’s in-progress marker (1984-01-24 08:00 UTC) is no date', () => {
    assert.equal(fileDate(443779200000, NOW), null);
    assert.equal(fileDate('443779200000', NOW), null);
    assert.equal(fileDate(443779200001, NOW), 443779200001, 'only the marker itself');
    assert.equal(parseFileRecord({ ...base, fileCreatedAt: 443779200000 }).record.fileCreatedAt, null);
  });

  test('a record carries them, and a bad one leaves the upload as it was', () => {
    const { record } = parseFileRecord({ ...base, fileCreatedAt: 1725530400000, fileModifiedAt: '1727337600000' });
    assert.equal(record.fileCreatedAt, 1725530400000);
    assert.equal(record.fileModifiedAt, 1727337600000);
    const bad = parseFileRecord({ ...base, fileCreatedAt: 'last week', fileModifiedAt: -5 });
    assert.ok(!bad.error, 'still recorded');
    assert.equal(bad.record.fileCreatedAt, null);
    assert.equal(bad.record.fileModifiedAt, null);
    const none = parseFileRecord(base).record;
    assert.deepEqual([none.fileCreatedAt, none.fileModifiedAt], [null, null]);
  });
});
