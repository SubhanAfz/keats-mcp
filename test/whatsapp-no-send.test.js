import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { load } from '../src/whatsapp-no-send.js';

test('whatsapp-no-send patches Baileys to block outbound chat stanzas and ack decrypted messages', async () => {
  const entry = pathToFileURL(createRequire(import.meta.url).resolve('baileys'));
  const socketUrl = new URL('./Socket/socket.js', entry).href;
  const recvUrl = new URL('./Socket/messages-recv.js', entry).href;

  const socketSource = await readFile(new URL(socketUrl), 'utf8');
  const patchedSocket = await load(socketUrl, {}, async () => ({ source: socketSource }));
  assert.match(patchedSocket.source, /if \(!\['ack', 'ib', 'iq'\]\.includes\(frame\.tag\)\) return Promise\.resolve\(\);/);

  const recvSource = await readFile(new URL(recvUrl), 'utf8');
  const patchedRecv = await load(recvUrl, {}, async () => ({ source: recvSource }));
  assert.doesNotMatch(patchedRecv.source, /await sendReceipt\(msg\.key\.remoteJid, participant, \[msg\.key\.id\], type\);/);
  assert.match(patchedRecv.source, /acked = true;\s+await sendMessageAck\(node\);/);
});
