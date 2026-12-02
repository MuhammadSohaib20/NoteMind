import {
  GenerationProvider,
  GenerationRequest,
  ResilientGenerationProvider,
} from '../../src/services/ai';

type Behaviour = 'ok' | 'busy' | 'bad-request';

/** Minimal provider that records how many times it was asked to generate. */
class StubProvider implements GenerationProvider {
  calls = 0;

  constructor(
    readonly name: string,
    readonly model: string,
    private readonly behaviour: Behaviour
  ) {}

  async generate(_request: GenerationRequest): Promise<string> {
    this.calls += 1;

    if (this.behaviour === 'busy') {
      const error: any = new Error('503 This model is currently experiencing high demand.');
      error.status = 503;
      throw error;
    }

    if (this.behaviour === 'bad-request') {
      const error: any = new Error('400 Invalid request');
      error.status = 400;
      throw error;
    }

    return `answer from ${this.model}`;
  }
}

describe('generation failover', () => {
  it('hops to the next model on a 503 instead of retrying the overloaded one', async () => {
    const primary = new StubProvider('gemini', 'failover-primary', 'busy');
    const fallback = new StubProvider('gemini', 'failover-fallback', 'ok');
    const chain = new ResilientGenerationProvider([primary, fallback]);

    await expect(chain.generate({ prompt: 'question' })).resolves.toBe(
      'answer from failover-fallback'
    );

    // The whole point: one attempt on a model that is out of capacity, then move on.
    expect(primary.calls).toBe(1);
    expect(fallback.calls).toBe(1);
  });

  it('skips a model that is cooling down after a capacity failure', async () => {
    const primary = new StubProvider('gemini', 'cooldown-primary', 'busy');
    const fallback = new StubProvider('gemini', 'cooldown-fallback', 'ok');
    const chain = new ResilientGenerationProvider([primary, fallback]);

    await chain.generate({ prompt: 'question' });
    await chain.generate({ prompt: 'question' });

    expect(primary.calls).toBe(1);
    expect(fallback.calls).toBe(2);
  });

  it('does not cool down a model that rejected the request as invalid', async () => {
    const primary = new StubProvider('gemini', 'bad-request-primary', 'bad-request');
    const fallback = new StubProvider('gemini', 'bad-request-fallback', 'ok');
    const chain = new ResilientGenerationProvider([primary, fallback]);

    await chain.generate({ prompt: 'question' });
    await chain.generate({ prompt: 'question' });

    expect(primary.calls).toBe(2);
    expect(fallback.calls).toBe(2);
  });

  it('reports the last error when every model fails', async () => {
    const primary = new StubProvider('gemini', 'all-fail-primary', 'busy');
    const fallback = new StubProvider('gemini', 'all-fail-fallback', 'busy');
    const chain = new ResilientGenerationProvider([primary, fallback]);

    await expect(chain.generate({ prompt: 'question' })).rejects.toThrow(/503/);
  });
});
