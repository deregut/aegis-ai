import { describe, it, expect, afterAll } from 'vitest';
import { env, setEnv, loadEnv } from './env.js';

// Keep the process.env source intact for other tests.
const original = { ...process.env };

afterAll(() => {
  process.env = { ...original };
  setEnv({});
});

describe('env live binding', () => {
  it('reads process.env by default', () => {
    process.env.S3_BUCKET = 'my-bucket';
    setEnv({});
    expect(env.S3_BUCKET).toBe('my-bucket');
  });

  it('setEnv overrides values and is visible through env', () => {
    setEnv({ S3_BUCKET: 'binding-bucket' });
    expect(env.S3_BUCKET).toBe('binding-bucket');
  });

  it('loadEnv returns a parsed Env snapshot', () => {
    setEnv({ PORT: '9999' });
    expect(loadEnv().PORT).toBe(9999);
  });
});
