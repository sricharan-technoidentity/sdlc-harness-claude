/**
 * Connection profiles.
 *
 * `loadTemporalConfig` is the only place that decides whether a run speaks to
 * Temporal Cloud or to a local dev server, and it decides from one variable —
 * the address. The risk is asymmetric: a local profile that leaks the Cloud
 * validations rejects a correct config with a confusing message, and a cloud
 * profile that loses them re-opens the three traps the file exists to encode.
 * Both directions are tested here.
 */
import { describe, expect, it } from 'vitest';
import { isLoopbackAddress, loadTemporalConfig } from '#lib/connection';

const cloud = {
  TEMPORAL_ADDRESS: 'ns.acct.tmprl.cloud:7233',
  TEMPORAL_NAMESPACE: 'ns.acct',
  TEMPORAL_API_KEY: 'eyJ0eXAiOiJKV1QifQ.payload.sig',
};

describe('isLoopbackAddress', () => {
  it('matches loopback hosts with and without a port', () => {
    for (const address of ['localhost:7233', 'localhost', '127.0.0.1:7233', '::1', '[::1]:7233']) {
      expect(isLoopbackAddress(address), address).toBe(true);
    }
  });

  it('does not match Cloud or a remote host', () => {
    for (const address of ['ns.acct.tmprl.cloud:7233', 'temporal.internal:7233', '10.0.0.5:7233']) {
      expect(isLoopbackAddress(address), address).toBe(false);
    }
  });

  it('does not match a hostname that merely contains a loopback name', () => {
    expect(isLoopbackAddress('localhost.evil.com:7233')).toBe(false);
  });
});

describe('loadTemporalConfig — local profile', () => {
  it('accepts a bare namespace and no API key', () => {
    const config = loadTemporalConfig({
      TEMPORAL_ADDRESS: 'localhost:7233',
      TEMPORAL_NAMESPACE: 'sdlc',
    } as NodeJS.ProcessEnv);

    expect(config.profile).toBe('local');
    expect(config.namespace).toBe('sdlc');
    expect(config.apiKey).toBeUndefined();
  });

  it('still defaults the shared task queue', () => {
    const config = loadTemporalConfig({
      TEMPORAL_ADDRESS: '127.0.0.1:7233',
      TEMPORAL_NAMESPACE: 'sdlc',
    } as NodeJS.ProcessEnv);

    expect(config.taskQueue).toBe('sdlc-agents');
  });

  it('ignores an API key that happens to be set', () => {
    const config = loadTemporalConfig({
      TEMPORAL_ADDRESS: 'localhost:7233',
      TEMPORAL_NAMESPACE: 'sdlc',
      TEMPORAL_API_KEY: 'not-a-jwt',
    } as NodeJS.ProcessEnv);

    expect(config.profile).toBe('local');
    expect(config.apiKey).toBeUndefined();
  });

  it('still requires an address and a namespace', () => {
    expect(() => loadTemporalConfig({ TEMPORAL_ADDRESS: 'localhost:7233' } as NodeJS.ProcessEnv)).toThrow(
      /TEMPORAL_NAMESPACE/,
    );
  });
});

describe('loadTemporalConfig — cloud profile (traps still armed)', () => {
  it('loads a well-formed Cloud config', () => {
    const config = loadTemporalConfig({ ...cloud } as NodeJS.ProcessEnv);
    expect(config.profile).toBe('cloud');
    expect(config.apiKey).toBe(cloud.TEMPORAL_API_KEY);
  });

  it('rejects a bare namespace (trap 3)', () => {
    expect(() =>
      loadTemporalConfig({ ...cloud, TEMPORAL_NAMESPACE: 'ns' } as NodeJS.ProcessEnv),
    ).toThrow(/<name>\.<accountId>/);
  });

  it('rejects an address that does not match the namespace', () => {
    expect(() =>
      loadTemporalConfig({ ...cloud, TEMPORAL_ADDRESS: 'other.acct.tmprl.cloud:7233' } as NodeJS.ProcessEnv),
    ).toThrow(/does not match/);
  });

  it('rejects a key that is not a JWT', () => {
    expect(() =>
      loadTemporalConfig({ ...cloud, TEMPORAL_API_KEY: 'sk-live-nope' } as NodeJS.ProcessEnv),
    ).toThrow(/JWT/);
  });

  it('still requires the API key', () => {
    const { TEMPORAL_API_KEY: _omitted, ...withoutKey } = cloud;
    expect(() => loadTemporalConfig(withoutKey as NodeJS.ProcessEnv)).toThrow(/TEMPORAL_API_KEY/);
  });
});
