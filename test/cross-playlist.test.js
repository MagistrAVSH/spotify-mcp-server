import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { connect, mockConfig, mockHttp, resultText } from './helpers.js';

const row = (id, by, name = id) => ({
  added_by: { id: by },
  item: {
    id,
    uri: `spotify:track:${id}`,
    name,
    duration_ms: 61000,
    artists: [{ name: 'Artist' }],
  },
});
const page = (url, items) => ({
  url: `${url}?limit=50&offset=0`,
  response: { items, total: items.length },
});
const me = { url: 'me', response: { id: 'me' } };

function tempState(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-playlist-'));
  process.env.SPOTIFY_CROSS_PLAYLISTS_FILE = path.join(dir, 'state.json');
  t.after(() => {
    delete process.env.SPOTIFY_CROSS_PLAYLISTS_FILE;
    fs.rmSync(dir, { recursive: true });
  });
}

test('checkPlaylist shows only new tracks from others, minus rejected ones, and remembers the names', async (t) => {
  tempState(t);
  mockConfig(t);
  const library = page('me/playlists', [
    { id: 'P', name: 'Shared' },
    { id: 'X', name: 'Trash' },
  ]);
  const shared = page('playlists/P/items', [
    row('mine', 'me'),
    row('good', 'friend'),
    row('bad-album', 'friend', 'Bad'),
    { ...row('file', 'friend'), is_local: true },
    { added_by: { id: 'friend' }, item: null },
  ]);
  const trash = page('playlists/X/items', [row('bad-single', 'me', 'Bad')]);
  mockHttp(t, [me, library, shared, trash, me, library, shared, trash]);
  const client = await connect(t);

  const first = await client.callTool({
    name: 'checkPlaylist',
    arguments: { playlist: 'shared', exclude: ['TRASH'] },
  });
  assert.equal(
    resultText(first),
    '1 track new in "Shared":\n\n1. "good" by Artist (1:01) - ID: good',
  );
  const second = await client.callTool({
    name: 'checkPlaylist',
    arguments: {},
  });
  assert.equal(resultText(second), 'Nothing new in "Shared".');
});

test('checkPlaylist asks for an ID when several playlists share the name', async (t) => {
  tempState(t);
  mockConfig(t);
  mockHttp(t, [
    me,
    page('me/playlists', [
      { id: 'A', name: 'Same' },
      { id: 'B', name: 'same' },
    ]),
  ]);
  const client = await connect(t);
  const result = await client.callTool({
    name: 'checkPlaylist',
    arguments: { playlist: 'Same' },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Pass an ID instead: A, B/);
});

test('saveTracks puts tracks into the library', async (t) => {
  mockConfig(t);
  mockHttp(t, [
    {
      url: 'me/library?uris=spotify%3Atrack%3A1%2Cspotify%3Atrack%3A2',
      method: 'PUT',
    },
  ]);
  const client = await connect(t);
  const result = await client.callTool({
    name: 'saveTracks',
    arguments: { trackIds: ['1', '2'] },
  });
  assert.equal(resultText(result), 'Saved 2 tracks to your Liked Songs');
});
