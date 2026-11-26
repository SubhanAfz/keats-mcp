import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const entry = pathToFileURL(createRequire(import.meta.url).resolve('baileys'));
const patches = new Map([
  [
    new URL('./Socket/socket.js', entry).href,
    {
      match: 'const sendNode = (frame) => {',
      // Allow server acknowledgements and connection queries. Suppress message, receipt and presence stanzas.
      replace: `const sendNode = (frame) => {
        if (!['ack', 'ib', 'iq'].includes(frame.tag)) return Promise.resolve();`
    }
  ],
  [
    new URL('./Socket/messages-recv.js', entry).href,
    {
      match: 'await sendReceipt(msg.key.remoteJid, participant, [msg.key.id], type);',
      // Acknowledge decrypted messages to the server without sending chat delivery receipts.
      replace: 'await sendMessageAck(node);'
    }
  ]
]);

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  const patch = patches.get(url);
  if (!patch) return loaded;

  const source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');
  if (source.split(patch.match).length !== 2) {
    throw new Error('The WhatsApp outbound filter does not match the installed Baileys version.');
  }
  return {
    ...loaded,
    source: source.replace(patch.match, patch.replace)
  };
}
