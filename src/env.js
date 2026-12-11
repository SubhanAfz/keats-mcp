import { fileURLToPath } from 'node:url';

if (process.env.KEATS_NO_ENV_FILE !== '1') {
  const envPath = fileURLToPath(new URL('../.env', import.meta.url));
  try {
    process.loadEnvFile(envPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}
