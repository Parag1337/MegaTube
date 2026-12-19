/**
 * Unit tests for lib/titles.ts metadata extraction.
 *
 * Covers:
 *   - real filename preserved (no video-<nodeId> fallback when name exists)
 *   - extension removed correctly
 *   - "Creator - Title.ext" parsing
 *   - creator extraction
 *   - title extraction
 *   - filename without delimiter
 *   - filename with multiple " - " delimiters
 *   - folder/path has no effect on title/creator
 *   - video anywhere in tree is treated normally
 *   - CDN wrapper suffixes are stripped
 *   - Watch_ prefix is stripped
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseVideoMetadata,
  parseVideoMetadataWithKnownCreators,
  titleFromFilename,
  slugify,
  normalizeCreatorName,
} from '@/lib/titles';

test('parseVideoMetadata: "Creator - Title.ext" -> creator + title without extension', () => {
  const { creator, title } = parseVideoMetadata('John Doe - My Amazing Video.mp4');
  assert.equal(creator, 'John Doe');
  assert.equal(title, 'My Amazing Video');
});

test('parseVideoMetadata: creator and title are trimmed', () => {
  const { creator, title } = parseVideoMetadata('  John Doe  -  My Amazing Video  .mp4');
  assert.equal(creator, 'John Doe');
  assert.equal(title, 'My Amazing Video');
});

test('parseVideoMetadata: multiple " - " delimiters keep remainder in title', () => {
  const { creator, title } = parseVideoMetadata('Creator - Part One - Part Two.mp4');
  assert.equal(creator, 'Creator');
  assert.equal(title, 'Part One - Part Two');
});

test('parseVideoMetadata: no delimiter -> title only, creator null', () => {
  const { creator, title } = parseVideoMetadata('Just A Title.mp4');
  assert.equal(creator, null);
  assert.equal(title, 'Just A Title');
});

test('parseVideoMetadata: underscore convention "Creator_-_Title"', () => {
  const { creator, title } = parseVideoMetadata('Creator_Name_-_Video_Title.mp4');
  assert.equal(creator, 'Creator Name');
  assert.equal(title, 'Video Title');
});

test('parseVideoMetadata: CDN suffix is stripped before parsing', () => {
  const { creator, title } = parseVideoMetadata(
    'Watch_Lady_Onyx_-_Strap_On_Deal_JOI.mp4_-_VOE___Content_Delivery_Network_(CDN)___Video_Cloud.mp4',
  );
  assert.equal(creator, 'Lady Onyx');
  assert.equal(title, 'Strap On Deal JOI');
});

test('parseVideoMetadata: Watch_ prefix is stripped before parsing', () => {
  const { creator, title } = parseVideoMetadata('Watch_Summer_Hart_-_You_Got_Pegged.mp4');
  assert.equal(creator, 'Summer Hart');
  assert.equal(title, 'You Got Pegged');
});

test('parseVideoMetadata: CDN suffix without Watch_ prefix', () => {
  const { creator, title } = parseVideoMetadata(
    'Lady_Onyx_-_Strap_On_Deal_JOI.mp4_-_VOE___Content_Delivery_Network_(CDN)___Video_Cloud.mp4',
  );
  assert.equal(creator, 'Lady Onyx');
  assert.equal(title, 'Strap On Deal JOI');
});

test('parseVideoMetadata: path does not affect title or creator', () => {
  const { creator, title } = parseVideoMetadata('/Some Folder/Creator Name - Test Video.mp4');
  assert.equal(creator, 'Creator Name');
  assert.equal(title, 'Test Video');
});

test('parseVideoMetadata: nested folder does not affect title or creator', () => {
  const { creator, title } = parseVideoMetadata(
    '/Random/Some/Nested/Folder/Creator Name - Test Video.mp4',
  );
  assert.equal(creator, 'Creator Name');
  assert.equal(title, 'Test Video');
});

test('parseVideoMetadata: never falls back to video-<nodeId> when real filename exists', () => {
  const { creator, title } = parseVideoMetadata('Creator - Title.mp4');
  assert.notEqual(title, 'video-anything');
  assert.notEqual(creator, 'video-anything');
});

test('titleFromFilename: strips extension and normalizes underscores', () => {
  assert.equal(titleFromFilename('My_Video_Title.mp4'), 'My Video Title');
  assert.equal(titleFromFilename('normal-title.mp4'), 'normal-title');
});

test('slugify: lowercase kebab-case ASCII only', () => {
  assert.equal(slugify('Hello World!'), 'hello-world');
  assert.equal(slugify('C++'), 'c');
});

test('normalizeCreatorName: strips generic prefixes', () => {
  assert.equal(normalizeCreatorName('JOI'), 'Unknown Creator');
  assert.equal(normalizeCreatorName('BBC'), 'Unknown Creator');
  assert.equal(normalizeCreatorName('POV'), 'Unknown Creator');
  assert.equal(normalizeCreatorName('Lady Onyx'), 'Lady Onyx');
});

test('known creators: plain underscore filename splits at the known creator', () => {
  const known = ['Domina Elara', 'Goddess Evelyn', 'Kristie Bish'];
  assert.deepEqual(
    parseVideoMetadataWithKnownCreators('Domina_Elara_Good_Boy_Training_Challenge.mp4', known),
    { creator: 'Domina Elara', title: 'Good Boy Training Challenge' },
  );
  assert.deepEqual(
    parseVideoMetadataWithKnownCreators('Goddess_Evelyn_Head_To_Toe_Worship.mp4', known),
    { creator: 'Goddess Evelyn', title: 'Head To Toe Worship' },
  );
});

test('known creators: longest whole-word prefix wins; no arbitrary splits', () => {
  // Both "Domina" and "Domina Elara" are known: the longer match wins.
  const known = ['Domina', 'Domina Elara'];
  assert.equal(
    parseVideoMetadataWithKnownCreators('Domina_Elara_Session.mp4', known).creator,
    'Domina Elara',
  );
  // Unknown prefix: never split arbitrarily.
  assert.deepEqual(
    parseVideoMetadataWithKnownCreators('Random_Person_Video_Title.mp4', known),
    { creator: null, title: 'Random Person Video Title' },
  );
  // Single remainder word is fine; creator alone (no remainder) is not a split.
  assert.equal(parseVideoMetadataWithKnownCreators('Domina_Elara_Session', known).title, 'Session');
  assert.equal(parseVideoMetadataWithKnownCreators('Domina_Elara', ['Domina Elara']).creator, null);
  // "Unknown Creator" bucket must never match as a name.
  assert.equal(
    parseVideoMetadataWithKnownCreators('Unknown_Creator_Video.mp4', ['Unknown Creator']).creator,
    null,
  );
  // En-dash separated underscore names: separator does not leak into title.
  assert.deepEqual(
    parseVideoMetadataWithKnownCreators('Sarah_Calanthe_–_First_Time_Getting_Pegged.mp4', ['Sarah Calanthe']),
    { creator: 'Sarah Calanthe', title: 'First Time Getting Pegged' },
  );
  // Degenerate one-character remainder is not a reliable split.
  assert.equal(
    parseVideoMetadataWithKnownCreators('worship_jasmine_h.mp4', ['Worship Jasmine']).creator,
    null,
  );
});

test('known creators: established conventions still take priority', () => {
  const known = ['Someone Else'];
  assert.deepEqual(
    parseVideoMetadataWithKnownCreators('Watch_Creator_Name_-_My_Title.mp4', known),
    { creator: 'Creator Name', title: 'My Title' },
  );
  assert.deepEqual(
    parseVideoMetadataWithKnownCreators('Creator Name - My Title.mp4', known),
    { creator: 'Creator Name', title: 'My Title' },
  );
});

test('parseVideoMetadata: spaced convention de-underscores the title remainder', () => {
  assert.deepEqual(
    parseVideoMetadata('Miss Roper - _Sucking_Your_Way_Onto_The_Sissy_Squad.mp4'),
    { creator: 'Miss Roper', title: 'Sucking Your Way Onto The Sissy Squad' },
  );
});

test('serializeVideo: display title never repeats creator and has no underscores', async () => {
  const { serializeVideo } = await import('@/lib/videos');
  const base = {
    id: 1, slug: 'x', megaUrl: null, thumbnail: null, thumbnailAvailable: false,
    fileSize: null, mimeType: null, duration: null, embedUrl: null, creatorId: 9,
    ownerUserId: 'u1', megaAccount: null,
  } as const;
  const legacy = serializeVideo({
    ...base,
    title: 'Domina_Elara_Full_Sissy_Transformation',
    megaFilename: 'Domina_Elara_Full_Sissy_Transformation',
    creator: { id: 9, slug: 'domina-elara', name: 'Domina Elara' },
  } as never);
  assert.equal(legacy.title, 'Full Sissy Transformation');
  assert.equal(legacy.creator?.name, 'Domina Elara');
  // A user-chosen title that merely starts with similar words is untouched
  // when it is not filename-derived.
  const renamed = serializeVideo({
    ...base,
    title: 'Domina Elara My Custom Cut',
    megaFilename: 'original_name.mp4',
    creator: { id: 9, slug: 'domina-elara', name: 'Domina Elara' },
  } as never);
  assert.equal(renamed.title, 'Domina Elara My Custom Cut');
});
