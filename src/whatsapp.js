import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import * as module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import QRCode from 'qrcode';
import { createVenioClient, sanitizeError } from './auto-venio.js';

const authDir = path.resolve(process.env.AUTO_VENIO_WHATSAPP_AUTH ||
  path.join(os.homedir(), '.local', 'share', 'auto-venio', 'whatsapp'));
const qrFile = path.join(authDir, 'pairing.png');
const logger = {
  level: 'silent',
  child() { return this; },
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}
};

async function run(mode, group) {
  if (!module.register) throw new Error('WhatsApp linking requires Node.js 20.6 or newer.');
  module.register('./whatsapp-no-send.js', import.meta.url);
  const { default: makeSocket, DisconnectReason, normalizeMessageContent, useMultiFileAuthState } =
    await import('baileys');
  if (process.platform !== 'win32') process.umask(0o077);
  await mkdir(authDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32' && (await stat(authDir)).mode & 0o077) {
    throw new Error('The WhatsApp session directory must be accessible only to your account.');
  }
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  if (mode !== 'link' && !state.creds.me?.id) throw new Error('Link WhatsApp first with npm run whatsapp:link.');

  let groupId = group?.endsWith('@g.us') ? group : undefined;
  let groupTitle = group?.trim();
  let submissions = Promise.resolve();
  const recentMessageIds = new Set();
  let announced = false;
  let activeSince;
  const venio = mode === 'auto' ? createVenioClient() : null;
  const stopKeepAlive = venio ? venio.startKeepAlive() : () => {};
  function receive({ messages, type }, since) {
    if ((type !== 'notify' && type !== 'append') || !groupId) return;
    for (const { key, message, messageTimestamp } of messages) {
      if (key.remoteJid !== groupId || !key.id || recentMessageIds.has(key.id)) continue;
      if (!(Number(messageTimestamp) >= since)) continue;
      const content = normalizeMessageContent(message);
      const text = (content?.conversation ?? content?.extendedTextMessage?.text)?.trim();
      if (!text || !/^[0-9]{1,10}$/.test(text)) continue;
      recentMessageIds.add(key.id);
      if (recentMessageIds.size > 512) recentMessageIds.delete(recentMessageIds.values().next().value);
      if (mode === 'auto') {
        submissions = submissions.then(() => {
          console.log(`Submitting WhatsApp code ${text} to Venio.`);
          return venio.submitCode(text);
        }).catch(error => console.error(`Venio submission failed: ${sanitizeError(error, 'submission failed')}`));
      } else {
        console.log(`Venio code candidate: ${text}`);
      }
    }
  }

  try {
  for (;;) {
    const socket = makeSocket({
      auth: state,
      emitOwnEvents: false,
      enableAutoSessionRecreation: false,
      fireInitQueries: false,
      getMessage: async () => undefined,
      logger,
      markOnlineOnConnect: false,
      shouldIgnoreJid: jid => !groupId || jid !== groupId,
      shouldSyncHistoryMessage: () => false,
      syncFullHistory: false
    });
    let saving = Promise.resolve();
    let qrWrites = Promise.resolve();
    try {
      const closed = await new Promise((resolve, reject) => {
        socket.ev.on('creds.update', () => {
          saving = saving.then(saveCreds);
          saving.catch(reject);
        });
        socket.ev.on('messages.upsert', event => {
          if (activeSince !== undefined) receive(event, activeSince);
        });
        socket.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
          try {
            if (qr && mode === 'link') {
              qrWrites = qrWrites.then(async () => {
                const image = await QRCode.toBuffer(qr, { width: 430 });
                await writeFile(qrFile, image, { mode: 0o600 });
                console.log(`WhatsApp QR ready at ${qrFile}`);
              });
              await qrWrites;
            }
            if (connection === 'close') resolve(lastDisconnect?.error?.output?.statusCode ?? 0);
            if (connection !== 'open') return;
            if (mode === 'link') {
              await saving;
              await qrWrites;
              resolve(null);
              return;
            }
            if (!groupId) {
              const groups = await socket.groupFetchAllParticipating();
              const matches = Object.values(groups).filter(item =>
                item.subject?.trim().toLowerCase() === groupTitle.toLowerCase());
              if (matches.length !== 1) throw new Error('Expected exactly one joined WhatsApp group with that title.');
              groupId = matches[0].id;
              groupTitle = matches[0].subject;
            }
            activeSince ??= Math.floor(Date.now() / 1000);
            if (!announced) console.log(mode === 'auto'
              ? `Watching ${groupTitle} for automatic Venio submissions.`
              : `Watching ${groupTitle} for Venio code candidates.`);
            announced = true;
          } catch (error) {
            reject(error);
          }
        });
      });
      if (closed === null) return;
      if (closed === DisconnectReason.loggedOut) throw new Error('WhatsApp unlinked this device. Link it again from WhatsApp.');
      if (mode === 'link' && closed !== DisconnectReason.restartRequired) {
        throw new Error(`WhatsApp pairing stopped (connection status ${closed}).`);
      }
      await setTimeout(1000);
    } finally {
      socket.end(undefined);
      await saving;
      await qrWrites;
      if (mode === 'link') await rm(qrFile, { force: true });
    }
  }
  } finally {
    stopKeepAlive();
  }
}

const [mode, argument, ...rest] = process.argv.slice(2);
const watching = mode === 'listen' || mode === 'auto';
if (rest.length || !(mode === 'link' && argument === undefined || watching && argument?.trim())) {
  console.error('Run npm run whatsapp:link, npm run whatsapp:listen -- "<group>", or npm run auto-venio:whatsapp -- "<group>".');
  process.exitCode = 1;
} else {
  try {
    await run(mode, watching ? argument.trim() : undefined);
    if (mode === 'link') console.log('WhatsApp linked and verified.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
