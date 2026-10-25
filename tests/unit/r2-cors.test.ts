import { describe, expect, it, vi } from 'vitest';
import { GetBucketCorsCommand, PutBucketCorsCommand, S3Client } from '@aws-sdk/client-s3';
import { ensureBucketCors } from '../../worker/services/r2';

describe('R2 bucket CORS auto-configuration', () => {
  it('creates a least-origin policy when the bucket has no CORS rules', async () => {
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof GetBucketCorsCommand) throw Object.assign(new Error('missing CORS'), { name: 'NoSuchCORSConfiguration' });
      if (command instanceof PutBucketCorsCommand) return {};
      throw new Error('Unexpected S3 command');
    });
    const client = { send } as unknown as S3Client;

    const result = await ensureBucketCors(client, 'my-bucket', 'https://drive.example.com/path');

    expect(result).toEqual({ changed: true });
    const put = send.mock.calls.find(([command]) => command instanceof PutBucketCorsCommand)?.[0] as PutBucketCorsCommand;
    expect(put.input.CORSConfiguration?.CORSRules?.[0]).toMatchObject({
      ID: 'r2-drive-next-auto',
      AllowedOrigins: ['https://drive.example.com'],
      AllowedMethods: expect.arrayContaining(['GET', 'HEAD', 'PUT']),
      AllowedHeaders: expect.arrayContaining(['Content-Type']),
      ExposeHeaders: expect.arrayContaining(['ETag']),
      MaxAgeSeconds: 3600,
    });
  });

  it('preserves existing rules and other origins while adding the app origin first', async () => {
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof GetBucketCorsCommand) {
        return { CORSRules: [
          { ID: 'shared-rule', AllowedOrigins: ['https://drive.example.com', 'https://legacy.example.com'], AllowedMethods: ['GET'], AllowedHeaders: ['Accept'], ExposeHeaders: ['ETag'], MaxAgeSeconds: 120 },
          { ID: 'other-rule', AllowedOrigins: ['https://other.example.com'], AllowedMethods: ['POST'], AllowedHeaders: ['Authorization'], ExposeHeaders: ['x-request-id'], MaxAgeSeconds: 600 },
        ] };
      }
      if (command instanceof PutBucketCorsCommand) return {};
      throw new Error('Unexpected S3 command');
    });
    const client = { send } as unknown as S3Client;

    await ensureBucketCors(client, 'my-bucket', 'https://drive.example.com');

    const put = send.mock.calls.find(([command]) => command instanceof PutBucketCorsCommand)?.[0] as PutBucketCorsCommand;
    const rules = put.input.CORSConfiguration?.CORSRules ?? [];
    expect(rules[0]).toMatchObject({
      ID: 'r2-drive-next-auto',
      AllowedOrigins: ['https://drive.example.com'],
      AllowedMethods: expect.arrayContaining(['GET', 'HEAD', 'PUT']),
      AllowedHeaders: expect.arrayContaining(['Accept', 'Content-Type']),
      ExposeHeaders: expect.arrayContaining(['ETag']),
      MaxAgeSeconds: 3600,
    });
    expect(rules[1]).toMatchObject({ ID: 'shared-rule', AllowedOrigins: ['https://legacy.example.com'] });
    expect(rules[2]).toMatchObject({ ID: 'other-rule', AllowedOrigins: ['https://other.example.com'], AllowedMethods: ['POST'] });
  });

  it('does not write the same managed rule repeatedly', async () => {
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof GetBucketCorsCommand) return { CORSRules: [{
        ID: 'r2-drive-next-auto', AllowedOrigins: ['https://drive.example.com'],
        AllowedMethods: ['GET', 'HEAD', 'PUT'], AllowedHeaders: ['Content-Type'],
        ExposeHeaders: ['ETag'], MaxAgeSeconds: 3600,
      }] };
      if (command instanceof PutBucketCorsCommand) return {};
      throw new Error('Unexpected S3 command');
    });
    const client = { send } as unknown as S3Client;

    const result = await ensureBucketCors(client, 'my-bucket', 'https://drive.example.com');

    expect(result).toEqual({ changed: false });
    expect(send.mock.calls.some(([command]) => command instanceof PutBucketCorsCommand)).toBe(false);
  });
});
