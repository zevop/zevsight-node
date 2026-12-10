import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZevSight, _resetExitHooks } from '../src/client';
import { scriptedFetch } from './helpers';

/** Real timers: the signal path waits on real promises. */
const tick = () => new Promise((r) => setTimeout(r, 20));

function client() {
  const f = scriptedFetch();
  const c = new ZevSight({ apiKey: 'zsi_test', endpoint: 'http://zs.test', service: 'api', fetch: f.fetch });
  const sent = () => f.calls.flatMap((call) => call.events.map((e) => e.body.message));
  return { c, sent };
}

const signal = (s: NodeJS.Signals) => (process.emit as (e: string, s: string) => boolean)(s, s);
let kill: ReturnType<typeof vi.spyOn>;

afterEach(() => {
  kill?.mockRestore();
  process.removeAllListeners('SIGTERM');
  process.removeAllListeners('SIGINT');
  _resetExitHooks();
});

describe('handleExit', () => {
  it('flushes but keeps sending when the app handles the signal itself', async () => {
    kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { c, sent } = client();
    const drained: string[] = [];
    // A graceful drain registered with once, after the client.
    process.once('SIGTERM', () => {
      drained.push('app');
      c.info('draining');
    });
    c.info('before');
    signal('SIGTERM');
    await tick();
    expect(drained).toEqual(['app']);
    expect(kill).not.toHaveBeenCalled();
    c.info('after');
    await c.flush();
    expect(sent()).toEqual(['before', 'draining', 'after']);
  });

  it('sends the lines of a Nest-style shutdown, then exits by the re-raised signal', async () => {
    kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { c, sent } = client();
    // Like enableShutdownHooks: run hooks, remove itself, raise again.
    const nest = async () => {
      c.info('closing app');
      await tick();
      c.info('app closed');
      process.off('SIGTERM', nest);
      signal('SIGTERM');
    };
    process.on('SIGTERM', nest);
    signal('SIGTERM');
    await tick();
    await tick();
    await tick();
    expect(sent()).toEqual(['closing app', 'app closed']);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM');
  });

  it('with no other listener, closes and exits by the signal', async () => {
    kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { c, sent } = client();
    c.info('last words');
    signal('SIGINT');
    await tick();
    expect(sent()).toEqual(['last words']);
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    c.info('ignored');
    expect(c.pending).toBe(0);
  });
});
