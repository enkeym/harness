import { loadEnv } from './env.mjs';

for (const [key, value] of Object.entries(loadEnv())) {
  process.env[key] = value;
}
